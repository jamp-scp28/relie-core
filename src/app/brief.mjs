/**
 * The brief: how agents read Relie's state from SQLite.
 * Ported from relie/server/src/app/brief.rs.
 */
import { goalEvents, lessons } from '../infra/db/goals.mjs';
import { declinedSince } from '../infra/db/board.mjs';

function day(at) {
  return typeof at === 'string' ? at.slice(0, 10) : '';
}

function clip(s, n) {
  const t = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(t);
  if (chars.length > n) {
    return `${chars.slice(0, n).join('')}\u2026`;
  }
  return t;
}

/** `status from: open to: working` -> `status open→working`. */
function eventLine(kind, data) {
  const raw = String(data ?? '');
  if (kind === 'status') {
    const fromPart = raw.split('from: ')[1];
    const from = fromPart ? (fromPart.trimStart().split(/\s+/)[0] || '?') : '?';
    const toPart = raw.split('to: ')[1];
    const to = toPart ? (toPart.trimStart().split(/\s+/)[0] || '?') : '?';
    const reasonIdx = raw.indexOf('reason: ');
    const why = reasonIdx !== -1 ? ` (${clip(raw.slice(reasonIdx + 8), 60)})` : '';
    return `status ${from}\u2192${to}${why}`;
  }
  return `${kind} ${clip(raw, 80)}`;
}

function parseGoalId(goal) {
  if (goal == null || goal === '') return null;
  if (typeof goal === 'number') return Number.isFinite(goal) ? Math.trunc(goal) : null;
  const parsed = Number.parseInt(String(goal).trim().replace(/^#/, ''), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseOnly(only) {
  if (only == null) return null;
  const list = Array.isArray(only) ? only : String(only).split(',');
  const cleaned = list.map((s) => String(s).trim()).filter(Boolean);
  return cleaned;
}

function parseSinceDays(since) {
  if (since == null || since === '') return 7;
  if (typeof since === 'number') return Number.isFinite(since) ? Math.trunc(since) : 7;
  const parsed = Number.parseInt(String(since).trim().replace(/d$/i, ''), 10);
  return Number.isFinite(parsed) ? parsed : 7;
}

function wants(onlyList, tldr, section) {
  if (onlyList !== null) {
    const target = section.toLowerCase();
    return onlyList.some((s) => s.toLowerCase() === target);
  }
  return !tldr || section === 'goals';
}

function count(db, sql, id) {
  const row = db.prepare(sql).get(id);
  return row ? Number(row.n ?? 0) : 0;
}

function goalsOf(db, { goalId, project, all, since30 }) {
  return db
    .prepare(
      `SELECT id, kind, title, status, done_when, autopilot, reopen_count FROM goals
       WHERE (?1 IS NULL OR id = ?1)
         AND (?1 IS NOT NULL OR project IS ?2 OR project = ?2 COLLATE NOCASE)
         AND (status NOT IN ('done', 'dropped') OR (?3 AND closed_at >= ?4) OR id = ?1)
       ORDER BY status IN ('done', 'dropped'), kind = 'group', id DESC LIMIT 40`,
    )
    .all(goalId, project, all ? 1 : 0, since30);
}

function finish(project, lines) {
  if (lines.length === 0) return '';
  const head = `project: ${project ?? '(none)'}`;
  return [head, ...lines].join('\n');
}

/**
 * Builds the brief text from SQLite. Returns `''` when the project has nothing to tell.
 */
export function buildBrief(db, opts = {}) {
  const projectRaw = opts.project != null ? String(opts.project).trim() : '';
  const project = projectRaw || null;
  const goalId = parseGoalId(opts.goal);
  const onlyList = parseOnly(opts.only);
  const sinceDays = Math.max(1, parseSinceDays(opts.since));
  const all = Boolean(opts.all);
  const tldr = Boolean(opts.tldr);

  const nowMs = opts.now instanceof Date ? opts.now.getTime() : Date.now();
  const since = new Date(nowMs - sinceDays * 86_400_000).toISOString();
  const since30 = new Date(nowMs - 30 * 86_400_000).toISOString();

  const out = [];
  const rows = goalsOf(db, { goalId, project, all, since30 });

  for (const g of rows) {
    if (g.kind === 'group') {
      if (!wants(onlyList, tldr, 'loose') && !wants(onlyList, tldr, 'goals')) {
        continue;
      }
      const steps = count(db, 'SELECT COUNT(*) AS n FROM proposals WHERE goal_id = ?1', g.id);
      const tasks = count(
        db,
        'SELECT COUNT(*) AS n FROM tasks WHERE goal_id = ?1 AND done_at IS NULL AND archived = 0',
        g.id,
      );
      const parked = count(db, 'SELECT COUNT(*) AS n FROM parked WHERE goal_id = ?1', g.id);
      if (steps + tasks + parked === 0) {
        continue;
      }
      out.push(`group #${g.id} ${g.title}: ${steps} step(s), ${tasks} task(s), ${parked} parked`);
      if (tldr || !wants(onlyList, tldr, 'loose')) {
        continue;
      }
      const taskRows = db
        .prepare(
          `SELECT title, due, due_time FROM tasks WHERE goal_id = ?1 AND done_at IS NULL AND archived = 0
           ORDER BY due IS NULL, due, id LIMIT 5`,
        )
        .all(g.id);
      for (const t of taskRows) {
        const due = t.due != null
          ? ` (due ${t.due}${t.due_time != null ? ` ${t.due_time}` : ''})`
          : '';
        out.push(`  task: ${clip(t.title, 90)}${due}`);
      }
      const propRows = db
        .prepare('SELECT text FROM proposals WHERE goal_id = ?1 ORDER BY id DESC LIMIT 3')
        .all(g.id);
      for (const p of propRows) {
        out.push(`  step: ${clip(p.text, 100)}`);
      }
      continue;
    }

    if (!wants(onlyList, tldr, 'goals') && goalId == null) {
      continue;
    }

    let line = `goal #${g.id} [${g.status}] autopilot:${g.autopilot ? 'on' : 'off'}  "${clip(g.title, 80)}"`;
    if (g.done_when) {
      line += `  done_when: ${clip(g.done_when, 100)}`;
    }
    if (g.reopen_count > 0) {
      line += `  reopened:${g.reopen_count}`;
    }
    out.push(line);

    if (tldr) {
      continue;
    }

    if (wants(onlyList, tldr, 'events')) {
      const evs = goalEvents(db, g.id, { since, limit: 3 });
      if (evs.length > 0) {
        const list = evs.map((e) => `${day(e.at)} ${eventLine(e.kind, e.data)}`);
        out.push(`  last: ${list.join(' \u00b7 ')}`);
      }
    }

    if (wants(onlyList, tldr, 'gates')) {
      const gateRows = db
        .prepare("SELECT text FROM proposals WHERE goal_id = ?1 AND kind = 'gate' ORDER BY id")
        .all(g.id);
      const gates = gateRows.map((r) => clip(r.text.replace(/^(\[Gate\])+/, '').trim(), 70));
      if (gates.length > 0) {
        out.push(`  gates: ${gates.join(' \u00b7 ')}`);
      }
      const decisions = count(
        db,
        "SELECT COUNT(*) AS n FROM proposals WHERE goal_id = ?1 AND kind != 'gate'",
        g.id,
      );
      if (decisions > 0) {
        out.push(`  decisions: ${decisions} open`);
      }
    }

    if (wants(onlyList, tldr, 'claims')) {
      const claimRows = db
        .prepare(
          `SELECT cl.path, cl.session_id FROM claims cl JOIN sessions s ON s.id = cl.session_id
           WHERE s.goal_id = ?1 AND s.status != 'closed' ORDER BY cl.at DESC LIMIT 6`,
        )
        .all(g.id);
      const claims = claimRows.map((r) => `${r.path} (${r.session_id})`);
      if (claims.length > 0) {
        out.push(`  claims: ${claims.join(', ')}`);
      }
    }
  }

  if (goalId != null && project == null) {
    const row = db.prepare('SELECT project FROM goals WHERE id = ?1').get(goalId);
    return finish(row?.project ?? null, out);
  }

  if (goalId != null || tldr) {
    return finish(project, out);
  }

  if (wants(onlyList, tldr, 'recent')) {
    const recentRows = db
      .prepare(
        `SELECT s.title, s.updated_at, s.status FROM sessions s
         WHERE (s.project IS ?1 OR s.project = ?1 COLLATE NOCASE) AND s.goal_id IS NULL AND s.updated_at >= ?2
         ORDER BY s.updated_at DESC LIMIT 5`,
      )
      .all(project, since);
    if (recentRows.length > 0) {
      out.push('recent chats (no goal):');
      for (const r of recentRows) {
        out.push(`  ${day(r.updated_at)} [${r.status}] ${clip(r.title, 90)}`);
      }
    }
  }

  if (wants(onlyList, tldr, 'lessons')) {
    const lessonRows = lessons(db, project, 5).map((l) =>
      clip(String(l).replace(/^(?:lesson:)+/, '').trim(), 100),
    );
    if (lessonRows.length > 0) {
      out.push(`lessons: ${lessonRows.join(' \u00b7 ')}`);
    }
  }

  if (project != null) {
    const declined = declinedSince(db, project, since30);
    const listed =
      onlyList !== null && onlyList.some((s) => s.toLowerCase() === 'declined');
    if (listed) {
      out.push(`declined (30d): ${declined.length}`);
      for (const d of declined) {
        out.push(`  - ${clip(d, 120)}`);
      }
    } else if (declined.length > 0 && wants(onlyList, tldr, 'declined')) {
      out.push(
        `declined (30d): ${declined.length} \u2014 brief.ps1 --only declined lists them; don't re-propose them`,
      );
    }
  }

  return finish(project, out);
}
