import { randomUUID } from 'node:crypto';
import { inheritedPermissionMode, isReadOnlyPermissionMode } from '../domain/delegation-permissions.mjs';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { gitRun, listRepoCandidates, mergeOrAbort } from './batch-runner.mjs';
import { createSession } from './db/sessions.mjs';
import { recordSessionOrigin } from './db/provenance.mjs';
import { awaitChild, requestTurn } from '../app/delegate-results.mjs';

export function ensureWriters(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS delegate_writers (
    child TEXT PRIMARY KEY, request INTEGER NOT NULL, repo TEXT NOT NULL, base TEXT NOT NULL,
    checkout TEXT NOT NULL, branch TEXT NOT NULL, target TEXT NOT NULL, integration TEXT NOT NULL,
    owned TEXT NOT NULL, prompt TEXT NOT NULL, state TEXT NOT NULL, detail TEXT
  );
  CREATE INDEX IF NOT EXISTS writer_request ON delegate_writers(request,repo)`);
}

const git = async (cwd, ...args) => (await gitRun(cwd,args)).stdout;

export async function queueWriter(db, { parent, request, repo, own, prompt, engine, model, effort, routingRole, limit }) {
  if (!repo || !own?.length || own.some(p => !p || p !== p.trim() || /[\\:*?\[\]\x00-\x1f]/.test(p)
      || p.split('/').some(part => !part || ['.','..','.git'].includes(part.toLowerCase())))) {
    throw new Error('Specify --repo and repeat --own for exact repository-relative paths using /');
  }
  if (isReadOnlyPermissionMode(parent.permissionMode)) throw new Error('Read-only parent cannot launch a writer');
  const matches = (await listRepoCandidates(parent.dirs)).filter(r => r.name === repo || resolve(r.repoRoot) === resolve(repo));
  if (matches.length !== 1) throw new Error('Select one attached Git checkout by name or full path');
  const root = matches[0].repoRoot;
  ensureWriters(db);
  const head = await git(root,'rev-parse','HEAD');
  const token = randomUUID();
  const child = 'sess-' + token;
  const branch = 'relie/writer-' + token;
  const folder = join(dirname(root),'.relie-worktrees');
  const checkout = join(folder,'writer-' + token);
  // Reserve paths and the request snapshot atomically across parallel CLI launches.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare("SELECT status FROM sessions WHERE id=?").get(parent.id)?.status !== 'running' || requestTurn(db,parent.id) !== request) throw new Error('Parent request changed');
    const siblings = db.prepare('SELECT * FROM delegate_writers WHERE request=? AND repo=?').all(request,root);
    const paths = new Set(siblings.flatMap(s => JSON.parse(s.owned)).map(p => p.toLowerCase()));
    if (own.some(p => [...paths].some(path => path === p.toLowerCase() ||
        path.startsWith(p.toLowerCase() + '/') || p.toLowerCase().startsWith(path + '/')))) throw new Error('Overlapping writer paths in this request');
    const count = db.prepare("SELECT count(*) n FROM sessions WHERE parent_id=? AND status IN ('running','queued','pending')").get(parent.id).n;
    if (count >= limit) throw new Error('Delegation concurrency limit reached');
    const base = siblings[0]?.base ?? head;
    const integration = siblings[0]?.integration ?? join(folder,'integration-' + token);
    const target = siblings[0]?.target ?? 'relie/integration-' + token;
    createSession(db,{ id:child, parentId:parent.id, project:parent.project, goalId:parent.goalId,
      title:prompt.slice(0,120), engine, effort, routingRole, permissionMode:inheritedPermissionMode(parent) });
    db.prepare("UPDATE sessions SET status='queued', dirs=?, model=? WHERE id=?").run(JSON.stringify([checkout]),model || null,child);
    recordSessionOrigin(db,{sessionId:child,origin:'agent',parentSessionId:parent.id});
    awaitChild(db,parent.id,request,child);
    db.prepare(`INSERT INTO delegate_writers(child,request,repo,base,checkout,branch,target,integration,owned,prompt,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,'queued')`).run(child,request,root,base,checkout,branch,target,integration,JSON.stringify(own),prompt);
    db.exec('COMMIT');
    return { id:child, branch, checkout, base, integration, target };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function writerFor(db,id) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='delegate_writers'").get()) return null;
  return db.prepare('SELECT * FROM delegate_writers WHERE child=?').get(id);
}

export async function launchWriters(db,api) {
  const rows = db.prepare(`SELECT w.*,d.parent,d.expires,d.state AS waiting FROM delegate_writers w
    JOIN delegate_returns d ON w.child=d.child WHERE w.state='queued'`).all();
  for (const w of rows) {
    if (!db.prepare("UPDATE delegate_writers SET state='starting' WHERE child=? AND state='queued'").run(w.child).changes) continue;
    try {
      if (db.prepare("SELECT status FROM sessions WHERE id=?").get(w.parent)?.status === 'closed') throw new Error('Parent closed');
      if (!api?.isStandalone) throw new Error('Writer needs a standalone Relie Web runner');
      // A newer user message does not cancel the assignment; only cancel, stop waiting or expiry do.
      if (w.waiting !== 'waiting' || Date.now() >= w.expires) throw new Error('Request expired or cancelled');
      await git(w.repo,'worktree','add','-b',w.branch,w.checkout,w.base);
      if (!db.prepare("SELECT 1 FROM delegate_returns WHERE child=? AND state='waiting'").get(w.child))
        throw new Error('Request cancelled');
      const prompt = w.prompt + '\nWork only in the current isolated checkout. Edit only ' + w.owned +
        '. Run relevant checks and report evidence. Leave Git operations to Relie. End with RESULT: READY only if checks passed and work is complete.';
      await api.sendMessage(w.child,prompt,{ author:'agent',queue:false });
      db.prepare("UPDATE delegate_writers SET state='working' WHERE child=?").run(w.child);
    } catch (e) {
      db.prepare("UPDATE delegate_writers SET state='blocked',detail=? WHERE child=?").run(e.message,w.child);
      db.prepare("UPDATE sessions SET status='error' WHERE id=? AND status='queued'").run(w.child);
    }
  }
}

async function assertBranch(path,branch,base) {
  if (await git(path,'branch','--show-current') !== branch) throw new Error('Unexpected branch in ' + path);
  await git(path,'merge-base','--is-ancestor',base,'HEAD');
}

async function names(path,...args) {
  return (await gitRun(path,args,{raw:true})).stdout.split('\0').filter(Boolean);
}

// One claimed parent turn processes siblings sequentially. Only the integration
// checkout is merged. Neither the source checkout nor the base ref is touched.
export async function integrateWriter(db,result,stillCurrent) {
  const w = writerFor(db,result.child);
  if (!w) return;
  Object.assign(result,{ checkout:w.checkout,branch:w.branch,integration:w.integration,target:w.target,base:w.base });
  if (w.state === 'integrated') {
    Object.assign(result,JSON.parse(w.detail));
    return;
  }
  try {
    if (result.outcome !== 'completed' || !result.ready) throw new Error(w.detail || 'Writer did not confirm passing checks');
    if (db.prepare("SELECT count(*) n FROM turns WHERE session_id=? AND role='user'").get(w.child).n !== 1)
      throw new Error('Writer received a follow-up. Review changes manually');
    await assertBranch(w.checkout,w.branch,w.base);
    const owned = new Set(JSON.parse(w.owned));
    const files = [...await names(w.checkout,'diff','--name-only','--no-renames','-z',w.base,'--'),
      ...await names(w.checkout,'ls-files','--others','--exclude-standard','-z')];
    const check = paths => {
      const extra = paths.filter(p => !owned.has(p));
      if (extra.length) throw new Error('Outside assignment: ' + extra.join(', '));
      if (!paths.length) throw new Error('No changes from assigned revision');
    };
    check(files);
    if (!stillCurrent()) throw new Error('Request cancelled');
    // Already-staged deletions (including the source of git mv) no longer
    // match a Git pathspec. Stage only paths still present or unstaged.
    const unstaged = [...await names(w.checkout,'diff','--name-only','--no-renames','-z','--'),
      ...await names(w.checkout,'ls-files','--others','--exclude-standard','-z')];
    if (unstaged.length) {
      check(unstaged);
      await git(w.checkout,'--literal-pathspecs','add','-A','--',...new Set(unstaged));
    }
    check(await names(w.checkout,'diff','--cached','--name-only','--no-renames','-z',w.base,'--'));
    await git(w.checkout,'diff','--cached','--check',w.base);
    if (await git(w.checkout,'diff','--cached','--name-only')) {
      await git(w.checkout,'commit','-m','Relie writer ' + w.child);
    }
    if (await git(w.checkout,'status','--porcelain')) throw new Error('Writer has uncommitted edits');
    const commit = await git(w.checkout,'rev-parse','HEAD');
    const changed = await names(w.checkout,'diff','--name-only','--no-renames','-z',w.base,commit,'--');
    check(changed);
    if (!stillCurrent()) throw new Error('Request cancelled');
    if (!existsSync(w.integration)) await git(w.repo,'worktree','add','-b',w.target,w.integration,w.base);
    await assertBranch(w.integration,w.target,w.base);
    if (await git(w.integration,'status','--porcelain')) throw new Error('Integration checkout has uncommitted edits');
    if (!stillCurrent()) throw new Error('Request cancelled');
    await mergeOrAbort(w.integration,['--no-edit',commit]);
    await git(w.integration,'diff','--check',w.base,'HEAD');
    const detail = { outcome:'integrated',commit,changed };
    Object.assign(result,detail);
    db.prepare("UPDATE delegate_writers SET state='integrated',detail=? WHERE child=?").run(JSON.stringify(detail),w.child);
  } catch (err) {
    result.error = err.message.slice(0,800);
    if (result.outcome === 'completed') result.outcome = 'blocked';
    db.prepare("UPDATE delegate_writers SET state='blocked',detail=? WHERE child=?").run(result.error,w.child);
  }
}
