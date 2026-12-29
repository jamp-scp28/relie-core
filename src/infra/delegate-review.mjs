import { gitRun } from './batch-runner.mjs';
import { writerFor } from './delegate-writers.mjs';

export function ensureReviews(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS delegate_reviews(
    child TEXT PRIMARY KEY, writer TEXT NOT NULL, integration TEXT NOT NULL,
    head TEXT NOT NULL, verdict TEXT NOT NULL DEFAULT 'pending'
  )`);
}

export function reviewFor(db,id) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='delegate_reviews'").get()) return null;
  return db.prepare('SELECT * FROM delegate_reviews WHERE child=?').get(id);
}

const git = async (cwd,...args) => (await gitRun(cwd,args)).stdout;

export async function reviewTarget(db,parent,id) {
  const w = writerFor(db,id);
  if (!w || w.state !== 'integrated' || !db.prepare('SELECT 1 FROM delegate_returns WHERE parent=? AND child=?').get(parent,id))
    throw new Error('Select an integrated assignment from this coordinator');
  if (db.prepare("SELECT 1 FROM delegate_writers WHERE integration=? AND state!='integrated'").get(w.integration))
    throw new Error('Integration is incomplete');
  if (await git(w.integration,'branch','--show-current') !== w.target ||
      await git(w.integration,'status','--porcelain')) throw new Error('Integration checkout changed');
  const head = await git(w.integration,'rev-parse','HEAD');
  for (const row of db.prepare('SELECT detail FROM delegate_writers WHERE integration=?').all(w.integration))
    await git(w.integration,'merge-base','--is-ancestor',JSON.parse(row.detail).commit,head);
  return { writer:id, integration:w.integration, head, base:w.base };
}

export async function finishReview(db,parent,result,text) {
  const review = reviewFor(db,result.child);
  if (!review) return;
  let verdict = 'incomplete';
  if (result.outcome === 'completed' && db.prepare("SELECT count(*) n FROM turns WHERE session_id=? AND role='user'").get(result.child).n === 1) {
    try {
      const target = await reviewTarget(db,parent,review.writer);
      const match = /(?:^|\n)RESULT: (APPROVE|NEEDS_FIX)\s*$/.exec(text);
      if (target.head !== review.head) verdict = 'stale';
      else if (match && text.slice(0,match.index).trim()) verdict = match[1].toLowerCase();
    } catch { verdict = 'stale'; }
  }
  db.prepare('UPDATE delegate_reviews SET verdict=? WHERE child=?').run(verdict,result.child);
  if (verdict === 'approve' || verdict === 'needs_fix') {
    // A combined rejection cannot identify the responsible writer. A stale
    // or ambiguous turn must never overwrite previously resolved evidence.
    const writers = db.prepare("SELECT child FROM delegate_writers WHERE integration=? AND state='integrated'").all(review.integration);
    if ((verdict === 'approve' || writers.length === 1) &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='brain_turn_metrics'").get()) {
      const resolve = db.prepare(`UPDATE brain_turn_metrics SET accepted=?, outcome=?, evidence_json=?
        WHERE session_id=? AND attempt_id IS NOT NULL AND decision_id IS NOT NULL
          AND accepted IS NULL AND outcome='pending' AND role='execute'
          AND (SELECT count(*) FROM brain_turn_metrics WHERE session_id=? AND attempt_id IS NOT NULL)=1`);
      for (const { child } of writers) {
        resolve.run(verdict === 'approve' ? 1 : 0, verdict === 'approve' ? 'accepted' : 'rejected',
          JSON.stringify({ review: result.child, head: review.head, verdict }), child, child);
      }
    }
  }
  Object.assign(result,{ verdict, reviewedHead:review.head, writer:review.writer });
  if (verdict !== 'approve') result.outcome = 'blocked';
}

// Retain the integration checkout and all refs. Never force-remove a worktree.
export async function cleanupWriter(db,parent,id) {
  ensureReviews(db);
  const target = await reviewTarget(db,parent,id);
  const recent = db.prepare(`SELECT head,verdict FROM delegate_reviews WHERE integration=?
    ORDER BY rowid DESC LIMIT 1`).get(target.integration);
  if (recent?.head !== target.head || recent.verdict !== 'approve') throw new Error('Current integration needs approval');
  const w = writerFor(db,id);
  if (await git(w.checkout,'branch','--show-current') !== w.branch ||
      await git(w.checkout,'rev-parse','HEAD') !== JSON.parse(w.detail).commit ||
      await git(w.checkout,'status','--porcelain','--ignored')) throw new Error('Writer has local changes or ignored files');
  const lock = db.prepare("UPDATE sessions SET status='closed' WHERE id=? AND status='idle'").run(id);
  if (!lock.changes) throw new Error('Writer must be idle');
  try {
    await git(w.repo,'worktree','remove',w.checkout);
  } catch (error) {
    db.prepare("UPDATE sessions SET status='idle' WHERE id=? AND status='closed'").run(id);
    throw error;
  }
  return { removed:w.checkout, retainedBranch:w.branch, integration:w.integration };
}
