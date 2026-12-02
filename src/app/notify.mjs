/**
 * Desk notifications for the cockpit: when a session finishes a turn, an approval starts
 * waiting, or a batch leaves `running`, ring the terminal with OSC 9 + BEL. Windows Terminal
 * turns BEL into a sound and/or taskbar flash; WezTerm, iTerm2, Ghostty and others show OSC 9
 * as a desktop notification.
 *
 * Deliberately no OS toast helper: spawning a scripting host from Node to raise one is what EDR
 * flags (see test/edr-guard.test.mjs), and the terminal already owns the window to flash.
 *
 * Works from `relie.db` state changes, so it covers sessions run by Relie Desktop and by the
 * standalone runner alike. Runs on its own timer so it keeps firing while a chat or resumed CLI
 * has the terminal. `RELIE_NOTIFY=off` turns it off.
 */

const FINISHED = new Set(['idle', 'error']);
const MAX_LINES = 3;

/** False when `RELIE_NOTIFY` is off/none/0/false/no; on by default. */
export function notifyEnabled(env = process.env) {
  const raw = String(env?.RELIE_NOTIFY ?? '').trim().toLowerCase();
  return !['off', 'none', '0', 'false', 'no'].includes(raw);
}

/** Reads the minimal state the notifier diffs: open sessions and recent batches. */
export function readNotifyState(db) {
  const sessions = new Map();
  const rows = db
    .prepare(
      `SELECT s.id, s.title, s.status,
         (SELECT short FROM titles tt WHERE tt.kind = 'session' AND tt.ref_id = s.id) AS short_title
       FROM sessions s WHERE s.status != 'closed' ORDER BY s.updated_at DESC LIMIT 500`
    )
    .all();
  for (const r of rows) sessions.set(r.id, { status: r.status, title: r.short_title || r.title || r.id });

  const batches = new Map();
  for (const r of db.prepare('SELECT id, title, status FROM batches ORDER BY id DESC LIMIT 30').all()) {
    batches.set(r.id, { status: r.status, title: r.title || `#${r.id}` });
  }
  return { sessions, batches };
}

/**
 * Compares two snapshots ({ sessions, batches, approvals }) and returns the events worth a
 * notification. `prev` null means "first look": nothing fires, it only sets the baseline.
 */
export function diffEvents(prev, next) {
  if (!prev) return [];
  const events = [];
  const titleOf = (id) => next.sessions.get(id)?.title ?? prev.sessions.get(id)?.title ?? id;

  const seenApprovals = new Set((prev.approvals ?? []).map((a) => a.id));
  for (const a of next.approvals ?? []) {
    if (!seenApprovals.has(a.id)) {
      const sid = a.sessionId ?? a.session_id;
      events.push({ kind: 'approval', title: sid ? titleOf(sid) : a.tool ?? 'tool request' });
    }
  }
  for (const [id, s] of next.sessions) {
    if (prev.sessions.get(id)?.status === 'running' && FINISHED.has(s.status)) {
      events.push({ kind: s.status === 'error' ? 'failed' : 'finished', title: s.title });
    }
  }
  for (const [id, b] of next.batches) {
    if (prev.batches.get(id)?.status === 'running' && b.status !== 'running' && b.status !== 'cancelled') {
      events.push({ kind: 'batch', status: b.status, title: b.title });
    }
  }
  return events;
}

const LABEL = {
  approval: () => 'Approval needed',
  failed: () => 'Session failed',
  finished: () => 'Session finished',
  batch: (e) => `Batch ${e.status}`,
};
const ORDER = ['approval', 'failed', 'batch', 'finished'];

/** Folds one tick's events into a single { title, body } notification, most urgent first. */
export function summarize(events) {
  if (!events.length) return null;
  const sorted = [...events].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  if (sorted.length === 1) return { title: `relie · ${LABEL[sorted[0].kind](sorted[0])}`, body: sorted[0].title };
  const lines = sorted.slice(0, MAX_LINES).map((e) => `${LABEL[e.kind](e)}: ${e.title}`);
  if (sorted.length > MAX_LINES) lines.push(`+${sorted.length - MAX_LINES} more`);
  return { title: `relie · ${sorted.length} updates`, body: lines.join('\n') };
}

const clean = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();

/** Rings the terminal: OSC 9 (desktop notification in WezTerm/iTerm2/Ghostty/…) then BEL. */
export function ringBell(stdout, { title, body }) {
  if (!stdout?.isTTY) return;
  // OSC 9 first and terminated with ST, so terminals that ignore it still get the separate BEL.
  stdout.write(`\x1b]9;${clean(`${title}: ${body}`).slice(0, 200)}\x1b\\\x07`);
}

/**
 * Creates the notifier. `readState()` returns { sessions, batches }; `listApprovals()` returns the
 * pending approvals (may be async). Call `start()` once; `stop()` on exit; `tick()` is exposed for tests.
 */
export function createNotifier({
  db = null,
  readState = () => readNotifyState(db),
  listApprovals = async () => [],
  stdout = process.stdout,
  env = process.env,
  intervalMs = 2000,
  enabled = notifyEnabled(env),
} = {}) {
  let prev = null;
  let timer = null;
  let ticking = false;

  async function tick() {
    if (!enabled || ticking) return null;
    ticking = true;
    try {
      const state = readState();
      let approvals = prev?.approvals ?? [];
      try {
        const res = await listApprovals();
        if (Array.isArray(res)) approvals = res;
      } catch {
        // Keep the last known list so a transient API error doesn't re-announce everything.
      }
      const next = { ...state, approvals };
      const note = summarize(diffEvents(prev, next));
      prev = next;
      if (note) ringBell(stdout, note);
      return note;
    } catch {
      return null;
    } finally {
      ticking = false;
    }
  }

  return {
    enabled,
    tick,
    start() {
      if (!enabled || timer || intervalMs <= 0) return;
      tick();
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
