/**
 * Required review for autopilot edit turns.
 *
 * The runner records which files a turn changed (keyed by the user turn that started it) and
 * `relie delegate --role review` records that the turn asked for a review. The autopilot planner
 * then resumes a top-level goal session once when its latest turn edited files without a review.
 * Only node builtins are imported: the runner loads this module, so it must not pull in batch or delegate code.
 */

import { homedir } from 'node:os';
import path from 'node:path';

export const REVIEW_REQUIRED_MARK = '[relie:review-required]';
const RESULTS_PREFIX = 'Continue the original request using these delegated results';

export const REVIEW_REQUIRED_PROMPT =
  `${REVIEW_REQUIRED_MARK} Your last turn changed files without an independent review. ` +
  'Run `relie delegate --role review --return-result --json "<what changed, files, and the checks to run>"` now. ' +
  'It is read-only and routed by quota. After the receipt, finish your turn; Relie resumes you with the findings. ' +
  'Fix real findings, then give your final reply. If delegation is blocked, say why and stop.';

export function ensureTurnReview(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS turn_changes (
    session_id TEXT NOT NULL, request INTEGER NOT NULL, files TEXT NOT NULL,
    PRIMARY KEY (session_id, request));
  CREATE TABLE IF NOT EXISTS turn_reviews (
    session_id TEXT NOT NULL, request INTEGER NOT NULL, PRIMARY KEY (session_id, request))`);
}

function latestUserTurn(db, sessionId) {
  return db.prepare("SELECT id, text FROM turns WHERE session_id=? AND role='user' ORDER BY id DESC LIMIT 1").get(sessionId) ?? null;
}

/** Merge files changed during the session's current turn. Telemetry: never throws. */
export function recordTurnChanges(db, sessionId, files) {
  try {
    const list = (Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && f.trim());
    if (!list.length) return;
    const turn = latestUserTurn(db, sessionId);
    if (!turn) return;
    ensureTurnReview(db);
    const prev = db.prepare('SELECT files FROM turn_changes WHERE session_id=? AND request=?').get(sessionId, turn.id);
    const merged = [...new Set([...(prev ? JSON.parse(prev.files) : []), ...list])];
    db.prepare('INSERT OR REPLACE INTO turn_changes VALUES (?,?,?)').run(sessionId, turn.id, JSON.stringify(merged));
  } catch { /* Never break a turn over review bookkeeping. */ }
}

/** Mark the session's current turn as having delegated a review. */
export function markReviewDelegated(db, sessionId) {
  try {
    const turn = latestUserTurn(db, sessionId);
    if (!turn) return;
    ensureTurnReview(db);
    db.prepare('INSERT OR IGNORE INTO turn_reviews VALUES (?,?)').run(sessionId, turn.id);
  } catch { /* best effort */ }
}

/**
 * True only for markdown under the current user's Claude-managed auto-memory:
 * <home>/.claude/projects/<encoded-project>/memory/**.md (absolute paths only; `..` cannot escape).
 */
export function isClaudeAutoMemoryPath(file, { home = homedir(), platform = process.platform } = {}) {
  if (typeof file !== 'string' || typeof home !== 'string' || !file || !home) return false;
  const win = platform === 'win32';
  const norm = (v) => {
    const u = win ? v.replaceAll('\\', '/') : v;
    const n = path.posix.normalize(u).replace(/\/+$/, '');
    return win ? n.toLowerCase() : n;
  };
  const abs = (v) => (win ? /^[A-Za-z]:\//.test(v) || /^\/\/[^/]/.test(v) : v.startsWith('/'));
  const f = win ? file.replaceAll('\\', '/') : file;
  const h = win ? home.replaceAll('\\', '/') : home;
  if (!abs(f) || !abs(h)) return false;
  const root = `${norm(h)}/.claude/projects/`;
  const nf = norm(f);
  if (!nf.startsWith(root)) return false;
  const parts = nf.slice(root.length).split('/');
  return parts.length >= 3 && parts[0] !== '' && parts[1] === 'memory'
    && parts.every((x) => x && x !== '.' && x !== '..') && parts.at(-1).endsWith('.md');
}

/**
 * Files the latest turn changed when it still needs a review, else null.
 * Exempt: the turn delegated a review, it already answered a required-review nudge (one nudge per
 * change, never a loop), or it applied findings returned by an earlier review. Claude auto-memory
 * files outside the project are ignored (still recorded); real project files always count.
 */
export function pendingTurnReview(db, sessionId) {
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='turn_changes'").get()) return null;
    const turn = latestUserTurn(db, sessionId);
    if (!turn) return null;
    const row = db.prepare('SELECT files FROM turn_changes WHERE session_id=? AND request=?').get(sessionId, turn.id);
    const files = (row ? JSON.parse(row.files) : []).filter((f) => !isClaudeAutoMemoryPath(f));
    if (!files.length) return null;
    if (db.prepare('SELECT 1 FROM turn_reviews WHERE session_id=? AND request=?').get(sessionId, turn.id)) return null;
    const text = String(turn.text ?? '');
    if (text.includes(REVIEW_REQUIRED_MARK)) return null;
    // Only results answering a request that delegated a review. Results can arrive after a newer
    // message, so use the request they name, not the previous turn (legacy messages name none).
    const answered = /\nResults for request (\d+)\.\n/.exec(text)?.[1];
    if (text.includes(RESULTS_PREFIX) && (answered
      ? db.prepare('SELECT 1 FROM turn_reviews WHERE session_id=? AND request=?').get(sessionId, Number(answered))
      : db.prepare(`SELECT 1 FROM turn_reviews WHERE session_id=?1 AND request=(
        SELECT max(id) FROM turns WHERE session_id=?1 AND role='user' AND id<?2)`).get(sessionId, turn.id))) return null;
    return files;
  } catch {
    return null;
  }
}
