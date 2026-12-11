/**
 * Pure parsing of a /batch-plan reply: the "What You Are Approving (Expected Result)" bullets and the
 * "Wave | Task | Owned Files | Expected Outcome | Verification" table. The batch views use this to show
 * what a batch is for (and what each task should deliver) next to its tasks.
 */

const EXPECTED_RE = /expected\s+result/i;

function cleanLine(line) {
  return String(line ?? '').replace(/\s+$/, '');
}

/** True when `line` starts another section: a heading, a rule, a table, or a bold label like `**Target:**`. */
function isSectionBreak(line) {
  const t = line.trim();
  if (/^#{1,6}\s/.test(t)) return true;
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) return true;
  if (t.startsWith('|')) return true;
  if (/^\*\*[^*]+:?\*\*:?\s*$/.test(t)) return true;
  return false;
}

/**
 * Returns the Expected Result section of a plan reply (bullets/paragraph lines, Markdown kept),
 * or `''` when there is none.
 * @param {string} text
 * @returns {string}
 */
export function extractExpectedResult(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const at = lines.findIndex((l) => EXPECTED_RE.test(l) && (/^\s*#{1,6}\s/.test(l) || /\*\*/.test(l)));
  if (at === -1) return '';

  const out = [];
  // Text after the label on the same line ("**Expected Result:** it works") counts too.
  const inline = lines[at].replace(/^\s*#{1,6}\s*/, '').replace(/^.*expected\s+result[^:*]*\)?\s*:?\s*(\*\*)?\s*:?/i, '').trim();
  if (inline) out.push(inline);

  for (let i = at + 1; i < lines.length; i += 1) {
    const line = cleanLine(lines[i]);
    if (!line.trim()) {
      if (out.length > 0) {
        // A blank line ends the section unless more bullets follow right after it.
        const next = lines.slice(i + 1).find((l) => l.trim());
        if (!next || !/^\s*([-*•]|\d+[.)])\s/.test(next)) break;
      }
      continue;
    }
    if (isSectionBreak(line)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** Splits a Markdown table row into trimmed cells (`\|` and pipes inside `code` stay in their cell). */
export function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  // Pipes inside `code` spans are not column separators.
  const cells = [];
  let cur = '';
  let inCode = false;
  for (const ch of t) {
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && cur.endsWith('\\')) {
      cur = `${cur.slice(0, -1)}|`;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseFiles(cell) {
  const s = String(cell ?? '').trim();
  if (!s || /^[-–—]$|^n\/?a$|^none$/i.test(s)) return [];
  const ticked = [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
  if (ticked.length > 0) return ticked;
  return s.split(/[,;]|<br\s*\/?>/i).map((x) => x.trim()).filter(Boolean);
}

const COLUMN_KEYS = [
  ['wave', /^wave$|^w$/],
  ['task', /task|step|work/],
  ['ownedFiles', /owned|files?/],
  ['expectedOutcome', /outcome|result|deliver/],
  ['verification', /verif|check|test/],
];

/**
 * Parses the wave-by-wave plan table. Rows come back in order as
 * `{ wave, task, ownedFiles, expectedOutcome, verification }`; `[]` when the reply has no such table.
 * @param {string} text
 * @returns {Array<{ wave: number | null, task: string, ownedFiles: string[], expectedOutcome: string, verification: string }>}
 */
const WAVE_PLAN_RE = /<wave-plan>\s*([\s\S]*?)\s*<\/wave-plan>/gi;

function extractWavePlanJson(text) {
  const matches = [...String(text ?? '').matchAll(WAVE_PLAN_RE)];
  if (matches.length === 0) return null;
  const raw = matches[matches.length - 1][1]
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.tasks) ? parsed.tasks : null);
    if (!items || items.length === 0) return null;
    return items
      .map((item) => {
        const waveNum = Number(item?.wave);
        const task = String(item?.task ?? item?.title ?? '').trim();
        if (!task) return null;
        return {
          wave: Number.isFinite(waveNum) && waveNum > 0 ? waveNum : null,
          task,
          ownedFiles: Array.isArray(item?.ownedFiles)
            ? item.ownedFiles.map((f) => String(f ?? '').trim()).filter(Boolean)
            : [],
          expectedOutcome: String(item?.expectedOutcome ?? '').trim(),
          verification: String(item?.verification ?? '').trim(),
          ...(typeof item?.engine === 'string' && item.engine ? { engine: item.engine } : {}),
          ...(typeof item?.model === 'string' && item.model ? { model: item.model } : {}),
          ...(typeof item?.role === 'string' && item.role ? { role: item.role } : {}),
          ...(typeof item?.repo === 'string' && item.repo.trim() ? { repo: item.repo.trim() } : {}),
        };
      })
      .filter(Boolean);
  } catch {
    return null;
  }
}

export function extractWavePlan(text) {
  const fromJson = extractWavePlanJson(text);
  if (fromJson && fromJson.length > 0) return fromJson;
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].trim().startsWith('|')) continue;
    const header = splitRow(lines[i]).map((h) => h.replace(/\*/g, '').trim().toLowerCase());
    if (!header.some((h) => /^wave$/.test(h)) || !header.some((h) => /task/.test(h))) continue;
    if (!/^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) continue;

    const index = {};
    header.forEach((h, col) => {
      const hit = COLUMN_KEYS.find(([key, re]) => index[key] == null && re.test(h));
      if (hit) index[hit[0]] = col;
    });

    const rows = [];
    for (let j = i + 2; j < lines.length && lines[j].trim().startsWith('|'); j += 1) {
      const cells = splitRow(lines[j]);
      const cell = (key) => (index[key] != null ? cells[index[key]] ?? '' : '');
      const waveMatch = /(\d+)/.exec(cell('wave'));
      const task = cell('task').replace(/\*\*/g, '').trim();
      if (!task) continue;
      rows.push({
        wave: waveMatch ? Math.max(1, Number(waveMatch[1])) : null,
        task,
        ownedFiles: parseFiles(cell('ownedFiles')),
        expectedOutcome: cell('expectedOutcome'),
        verification: cell('verification'),
      });
    }
    return rows;
  }
  return [];
}

const TARGET_REPO_RE = /^\s*(?:[-*]\s*)?\**\s*target\s+repo(?:sitory)?\s*:?\s*\**\s*:?\s*(.+)$/im;
const LANDING_RE = /^\s*(?:[-*]\s*)?\**\s*landing\s*:?\s*\**\s*:?\s*(.+)$/im;

/**
 * The repo a plan says it targets: its `**Target Repository:** \`name\`` line, else the repo most
 * `<wave-plan>` rows name. Returns `''` when the plan doesn't say.
 * @param {string} text
 * @param {Array<{ repo?: string }>} [rows]
 */
export function extractTargetRepo(text, rows = []) {
  const m = TARGET_REPO_RE.exec(String(text ?? ''));
  if (m) {
    const rest = m[1].replace(/\*\*/g, '').trim();
    const name = (/`([^`]+)`/.exec(rest)?.[1] ?? rest.split(/[\s,(]/)[0]).trim();
    if (name) return name;
  }
  const counts = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const repo = String(r?.repo ?? '').trim();
    if (repo) counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

/**
 * The landing mode a plan requests via its `**Landing:** stacked|pr|merge` line, normalized to
 * `'stack'`, `'pr'`, or `'merge'`. Returns `''` when the plan doesn't specify a known landing mode.
 * @param {string} text
 * @returns {'stack' | 'pr' | 'merge' | ''}
 */
export function extractLanding(text) {
  const m = LANDING_RE.exec(String(text ?? ''));
  if (!m) return '';
  const rest = m[1].replace(/\*\*/g, '').trim();
  const token = (/`([^`]+)`/.exec(rest)?.[1] ?? rest.split(/[\s,(—–]+/)[0]).trim().toLowerCase();
  if (token === 'stacked' || token === 'stack') return 'stack';
  if (token === 'pr' || token === 'merge') return token;
  return '';
}

/**
 * Finds the newest assistant turn that holds a batch plan and returns
 * `{ expectedResult, rows, targetRepo, landing }`, or `null` when no turn looks like a plan.
 * @param {Array<{ role?: string, text?: string }>} turns chronological
 */
export function planFromTurns(turns) {
  const list = Array.isArray(turns) ? turns : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const t = list[i];
    if (!t || t.role === 'user' || typeof t.text !== 'string') continue;
    const expectedResult = extractExpectedResult(t.text);
    const rows = extractWavePlan(t.text);
    if (expectedResult || rows.length > 0) {
      return {
        expectedResult,
        rows,
        targetRepo: extractTargetRepo(t.text, rows),
        landing: extractLanding(t.text),
      };
    }
  }
  return null;
}

function words(s) {
  return new Set(
    String(s ?? '')
      .toLowerCase()
      .split(/[^a-z0-9_.\-/]+/)
      .filter((w) => w.length >= 4),
  );
}

function matchScore(task, row) {
  const hay = `${task?.title ?? ''}\n${task?.prompt ?? ''}`.toLowerCase();
  let score = 0;
  for (const f of row.ownedFiles) {
    const file = f.toLowerCase();
    const base = file.split('/').pop();
    if (hay.includes(file)) score += 4;
    else if (base && base.length >= 4 && hay.includes(base)) score += 2;
  }
  const taskWords = words(hay);
  for (const w of words(row.task)) if (taskWords.has(w)) score += 1;
  return score;
}

/**
 * Pairs batch tasks with plan rows and fills in each task's missing `ownedFiles`, `expectedOutcome`
 * and `verification`. Rows only pair with tasks in the same wave (when both know their wave), best
 * match first, each row used once; tasks with nothing in common with any row are left as they are.
 * @template T
 * @param {T[]} tasks
 * @param {ReturnType<typeof extractWavePlan>} rows
 * @returns {T[]}
 */
export function applyPlanToTasks(tasks, rows) {
  const list = Array.isArray(tasks) ? tasks : [];
  const plan = Array.isArray(rows) ? rows : [];
  if (list.length === 0 || plan.length === 0) return list;

  const pairs = [];
  list.forEach((task, ti) => {
    const wave = Number(task?.wave) || null;
    plan.forEach((row, ri) => {
      if (wave != null && row.wave != null && row.wave !== wave) return;
      const score = matchScore(task, row);
      if (score > 0) pairs.push({ ti, ri, score });
    });
  });
  pairs.sort((a, b) => b.score - a.score || a.ti - b.ti || a.ri - b.ri);

  const byTask = new Map();
  const usedRows = new Set();
  for (const p of pairs) {
    if (byTask.has(p.ti) || usedRows.has(p.ri)) continue;
    byTask.set(p.ti, plan[p.ri]);
    usedRows.add(p.ri);
  }

  return list.map((task, ti) => {
    const row = byTask.get(ti);
    if (!row) return task;
    const owned = Array.isArray(task?.ownedFiles) && task.ownedFiles.length > 0 ? task.ownedFiles : row.ownedFiles;
    return {
      ...task,
      ownedFiles: owned,
      expectedOutcome: String(task?.expectedOutcome ?? '').trim() || row.expectedOutcome,
      verification: String(task?.verification ?? '').trim() || row.verification,
    };
  });
}
