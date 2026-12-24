/**
 * Pure domain rules for parallel batches and wave-tagged goal steps.
 * Ported from relie/desktop/island-gpui/src/console/session.rs and relie/server/src/domain/agents.rs.
 */

import { isEnginePinned, isModelPinned } from './execution-policy.mjs';

const MAX_HEADLINE_CHARS = 140;

/**
 * Truncates `text` to at most `maxChars` Unicode code points, appending `…` when clipped.
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function truncateChars(text, maxChars) {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join('').trimEnd()}…`;
}

/**
 * Collapses `raw` to its first non-empty line with normalized whitespace.
 * @param {string} raw
 * @returns {string}
 */
function oneLineTitle(raw) {
  const first = String(raw ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return first ? first.split(/\s+/).filter(Boolean).join(' ') : '';
}

/**
 * Parses a leading `[Wave N]` or `[WN]` tag (case-insensitive) and returns `{ wave, rest }`.
 * Wave numbers `< 1` clamp to `1`. When no valid wave tag is present, `wave` is `null`.
 * @param {string} text
 * @returns {{ wave: number | null, rest: string }}
 */
export function parseWaveTag(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx > 1) {
      const tag = trimmed.slice(1, closeIdx).trim().toLowerCase();
      const match = /^wave\s*(\d+)$|^w\s*(\d+)$/.exec(tag);
      if (match) {
        const digits = match[1] ?? match[2];
        const parsed = Number.parseInt(digits, 10);
        if (Number.isSafeInteger(parsed)) {
          const restRaw = trimmed.slice(closeIdx + 1);
          const clean = restRaw.trimStart().replace(/^[:\-]+/, '').trim();
          const body = clean.length === 0 ? trimmed : clean;
          return { wave: Math.max(1, parsed), rest: body };
        }
      }
    }
  }
  return { wave: null, rest: trimmed };
}

/**
 * Returns true when a step string or proposal object carries a `[Wave N]` / `[WN]` tag.
 * @param {string | { text?: string, title?: string }} step
 * @returns {boolean}
 */
export function isWaveStep(step) {
  if (typeof step === 'string') {
    return parseWaveTag(step).wave !== null;
  }
  if (step && typeof step === 'object') {
    return parseWaveTag(step.text).wave !== null || parseWaveTag(step.title).wave !== null;
  }
  return false;
}

/**
 * Returns true when "Run All in Parallel" should be offered for the current step proposals:
 * either 2+ steps exist, or at least one step carries an explicit `[Wave N]` / `[WN]` tag.
 * @param {Array<string | { text?: string, title?: string }>} steps
 * @returns {boolean}
 */
export function shouldOfferBatchRun(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return false;
  if (steps.length >= 2) return true;
  return steps.some((step) => isWaveStep(step));
}

/**
 * Strips leading bullets (`-`, `*`, `•`) and `[Wave N]` / `[Immediate]`-style tags in any order.
 * @param {string} raw
 * @returns {{ wave: number | null, rest: string }}
 */
export function stripStepTags(raw) {
  let wave = null;
  let s = String(raw ?? '').trim();
  for (let i = 0; i < 4; i += 1) {
    let t = s.replace(/^[-*•]+/, '').trimStart();
    const parsed = parseWaveTag(t);
    if (wave === null && parsed.wave !== null) {
      wave = parsed.wave;
    }
    t = parsed.rest;
    if (t.startsWith('[')) {
      const closeIdx = t.indexOf(']');
      if (closeIdx > 1) {
        const tag = t.slice(1, closeIdx);
        if (tag.length <= 16 && /^[a-zA-Z0-9 ]+$/.test(tag)) {
          t = t.slice(closeIdx + 1).trimStart();
        }
      }
    }
    if (t.length === s.length) break;
    s = t;
  }
  return { wave, rest: s.trim() };
}

/**
 * Splits a step's text into a one-line headline (<= 140 chars) and remaining detail.
 * @param {string} raw
 * @returns {{ headline: string, detail: string }}
 */
export function stepSummary(raw) {
  const { rest: cleaned } = stripStepTags(raw);
  const nlIdx = cleaned.indexOf('\n');
  const first = (nlIdx === -1 ? cleaned : cleaned.slice(0, nlIdx)).trim();
  const rest = nlIdx === -1 ? '' : cleaned.slice(nlIdx + 1);

  let head = first;
  let tail = '';
  if (Array.from(first).length > MAX_HEADLINE_CHARS) {
    const sentenceIdx = first.indexOf('. ');
    if (
      sentenceIdx !== -1 &&
      Array.from(first.slice(0, sentenceIdx)).length < MAX_HEADLINE_CHARS
    ) {
      head = first.slice(0, sentenceIdx + 1);
      tail = first.slice(sentenceIdx + 2);
    }
  }

  const detail = `${tail} ${rest}`.trim().split(/\s+/).filter(Boolean).join(' ');
  return {
    headline: truncateChars(head, MAX_HEADLINE_CHARS),
    detail,
  };
}

/**
 * Builds a batch draft from a goal and its step proposals.
 * @param {{ id?: number | null, title?: string } | number | null | undefined} goal
 * @param {Array<string | { id?: number | null, proposalId?: number | null, session?: string, sessionId?: string, session_id?: string, title?: string, text?: string, engine?: string }>} steps
 * @returns {{
 *   title: string,
 *   goalId: number | null,
 *   sourceSessionId: string | null,
 *   maxConcurrency: number,
 *   tasks: Array<{ proposalId: number | null, title: string, prompt: string, wave: number, engine: string, skip: boolean }>
 * }}
 */
export function buildBatchDraft(goal, steps = []) {
  const goalObj = typeof goal === 'number' ? { id: goal } : goal;
  const goalId = goalObj?.id ?? null;
  const goalTitle = typeof goalObj?.title === 'string' ? goalObj.title.trim() : '';
  let title = 'Batch';
  if (goalId != null && goalTitle) {
    title = `Goal #${goalId}: ${goalTitle}`;
  } else if (goalId != null) {
    title = `Goal #${goalId} Batch`;
  } else if (goalTitle) {
    title = goalTitle;
  }

  const list = Array.isArray(steps) ? steps : [];
  const first = list[0];
  const rawSession =
    first && typeof first === 'object'
      ? first.sessionId ?? first.session_id ?? first.session ?? ''
      : '';
  const sourceSessionId = String(rawSession || '').trim() || null;

  const tasks = list.map((step) => {
    const p = typeof step === 'string' ? { text: step } : step ?? {};
    const textStr = String(p.text ?? '');
    const titleStr = String(p.title ?? '');
    const rawPrompt = textStr.trim() ? textStr : titleStr;
    const { wave: waveFromText, rest: prompt } = stripStepTags(rawPrompt);
    const wave = waveFromText ?? parseWaveTag(titleStr).wave ?? 1;
    const { headline } = stepSummary(prompt);
    const taskTitle = headline || oneLineTitle(titleStr);
    return {
      proposalId: p.proposalId ?? p.id ?? null,
      title: taskTitle,
      prompt,
      wave,
      engine: p.engine ?? 'claude',
      skip: false,
    };
  });

  return {
    title,
    goalId,
    sourceSessionId,
    maxConcurrency: 3,
    tasks,
  };
}

/**
 * Sets the agent (engine) and model every task runs with. Empty values leave each task's own choice;
 * a task whose engine changes drops its old model (it belonged to the other engine).
 * @param {Array<{ engine?: string, model?: string }>} tasks
 * @param {{ engine?: string, model?: string }} opts
 */
export function applyRunOptions(tasks, { engine = '', model = '' } = {}) {
  const eng = String(engine ?? '').trim();
  const mod = String(model ?? '').trim();
  return (tasks ?? []).map((t) => {
    const next = { ...t };
    const pinEngine = isEnginePinned(next);
    const pinModel = isModelPinned(next);
    const hasEngine = typeof next.engine === 'string' && next.engine.trim().length > 0;
    const hasModel = typeof next.model === 'string' && next.model.trim().length > 0;
    let engineChanged = false;

    if (eng && !(pinEngine && hasEngine)) {
      if (hasEngine && next.engine !== eng) {
        engineChanged = true;
        if (!pinModel) delete next.model;
      }
      next.engine = eng;
    }
    if (mod && !(pinModel && hasModel && !engineChanged)) {
      next.model = mod;
    }
    return next;
  });
}

/**
 * Computes progress metrics, control flags, and per-wave counts for a batch.
 * @param {{ status?: string, integrationBranch?: string, integration_branch?: string, tasks?: Array<{ wave?: number, status?: string }> }} batch
 * @returns {{
 *   total: number,
 *   completed: number,
 *   running: number,
 *   failed: number,
 *   queued: number,
 *   skipped: number,
 *   percent: number,
 *   canMerge: boolean,
 *   canOpenPr: boolean,
 *   canCancel: boolean,
 *   canResolve: boolean,
 *   hasIssues: boolean,
 *   waves: Array<{ wave: number, completed: number, total: number }>
 * }}
 */
export function summarizeBatch(batch) {
  let total = 0;
  let completed = 0;
  let running = 0;
  let failed = 0;
  let queued = 0;
  let skipped = 0;
  /** @type {Map<number, { completed: number, total: number }>} */
  const waveMap = new Map();

  const tasks = Array.isArray(batch?.tasks) ? batch.tasks : [];
  for (const t of tasks) {
    const st = String(t?.status ?? '').trim().toLowerCase();
    if (st === 'skipped') {
      skipped += 1;
      continue;
    }
    total += 1;
    const waveNum = Number.isFinite(t?.wave) ? t.wave : 1;
    let entry = waveMap.get(waveNum);
    if (!entry) {
      entry = { completed: 0, total: 0 };
      waveMap.set(waveNum, entry);
    }
    entry.total += 1;

    if (st === 'merged' || st === 'done') {
      completed += 1;
      entry.completed += 1;
    } else if (st === 'running' || st === 'merging') {
      running += 1;
    } else if (st === 'failed' || st === 'conflict') {
      failed += 1;
    } else {
      queued += 1;
    }
  }

  const batchStatus = String(batch?.status ?? '').trim().toLowerCase();
  const percent =
    total === 0
      ? batchStatus === 'completed' || batchStatus === 'merged' || batchStatus === 'pr_open'
        ? 100
        : 0
      : Math.min(100, Math.floor((completed * 100) / total));

  const integrationBranch = String(
    batch?.integrationBranch ?? batch?.integration_branch ?? '',
  ).trim();

  const canMerge = batchStatus === 'completed' && integrationBranch.length > 0;
  /** A finished batch can land either way: merged locally, or pushed with a pull request opened. */
  const canOpenPr = canMerge;
  const canCancel = batchStatus === 'running';
  const canResolve =
    failed > 0 &&
    running === 0 &&
    batchStatus !== 'running' &&
    batchStatus !== 'merged' &&
    batchStatus !== 'pr_open' &&
    batchStatus !== 'cancelled';

  const waves = Array.from(waveMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([wave, counts]) => ({
      wave,
      completed: counts.completed,
      total: counts.total,
    }));

  return {
    total,
    completed,
    running,
    failed,
    queued,
    skipped,
    percent,
    canMerge,
    canOpenPr,
    canCancel,
    canResolve,
    hasIssues: failed > 0,
    waves,
  };
}


const TICKET_RE = /\b([A-Z]{2,10}-\d+)\b/;
const TYPE_PREFIX_RE = /^(feature|feat|fix|bugfix|chore|refactor|docs|test|perf)\b/i;

function slugifyBranchPart(text, maxLen = 40) {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return slug.slice(0, maxLen).replace(/-+$/g, '');
}

/**
 * Proposes a conventional git branch name (`<type>/<ticket>-<slug>` or `<type>/<slug>`)
 * rather than `relie/batch-N`.
 */
export function proposeBranchName({ branch = '', title = '', goalId = null, type = '' } = {}) {
  const explicit = String(branch ?? '').trim().replace(/^refs\/heads\//, '');
  if (explicit && !explicit.startsWith('relie/')) {
    return explicit;
  }
  const rawTitle = String(title ?? '').trim();
  const typeMatch = TYPE_PREFIX_RE.exec(type || rawTitle);
  let branchType = typeMatch ? typeMatch[1].toLowerCase() : 'feature';
  if (branchType === 'feat') branchType = 'feature';
  if (branchType === 'bugfix') branchType = 'fix';

  const ticketMatch = TICKET_RE.exec(rawTitle);
  const ticket = ticketMatch ? ticketMatch[1] : '';
  const withoutTicket = ticket ? rawTitle.replace(ticket, '') : rawTitle;
  const cleaned = withoutTicket
    .replace(/^goal\s*#\d+\s*:?/i, '')
    .replace(TYPE_PREFIX_RE, '')
    .replace(/^[:\-\s]+/, '');
  const slug = slugifyBranchPart(cleaned) || (goalId != null ? `goal-${goalId}` : 'work');
  return ticket ? `${branchType}/${ticket}-${slug}` : `${branchType}/${slug}`;
}

/**
 * Returns the stacked PR branch name for a given wave: `${intBranch}-w${wave}`.
 * @param {string} intBranch
 * @param {number} wave
 * @returns {string}
 */
export function layerBranchName(intBranch, wave) {
  const branch = String(intBranch ?? '').trim();
  if (!branch) return '';
  const w = Number.isFinite(Number(wave)) ? Math.max(1, Math.trunc(Number(wave))) : 1;
  return `${branch}-w${w}`;
}

/**
 * Computes the stacked PR layout for a batch's active (non-skipped) waves:
 * when `batch.layers` declares wave groups (`{ index, name, waves }`), groups active waves by
 * those declared layers with `branch = `${intBranch}-l${n}``; otherwise falls back to one layer
 * per wave (`layerBranchName(intBranch, wave)`). Layer 1 is based on `baseBranch`, and each
 * subsequent layer is based on the layer below it.
 * @param {{ baseBranch?: string, base_branch?: string, integrationBranch?: string, integration_branch?: string, layers?: Array<{ index?: number, name?: string, waves?: number[] }>, tasks?: Array<{ wave?: number, status?: string }> }} batch
 * @returns {Array<{ wave: number, branch: string, base: string, index?: number, name?: string, waves?: number[] }>}
 */
export function stackLayout(batch) {
  const intBranch = String(batch?.integrationBranch ?? batch?.integration_branch ?? '').trim();
  if (!intBranch) return [];
  const baseBranch = String(batch?.baseBranch ?? batch?.base_branch ?? '').trim();
  const tasks = Array.isArray(batch?.tasks) ? batch.tasks : [];

  const waveSet = new Set();
  for (const t of tasks) {
    const st = String(t?.status ?? '').trim().toLowerCase();
    if (st === 'skipped') continue;
    const wave = Number.isFinite(Number(t?.wave)) ? Math.max(1, Math.trunc(Number(t.wave))) : 1;
    waveSet.add(wave);
  }
  if (waveSet.size === 0) return [];

  const declared = (Array.isArray(batch?.layers) ? batch.layers : [])
    .filter((l) => l && Array.isArray(l.waves) && l.waves.length > 0);
  if (declared.length > 0) {
    const ordered = declared
      .map((l, idx) => ({
        layer: l,
        ord: idx,
        index: Number.isFinite(Number(l.index)) && Number(l.index) > 0 ? Math.trunc(Number(l.index)) : idx + 1,
      }))
      .sort((a, b) => a.index - b.index || a.ord - b.ord);

    let prevBase = baseBranch;
    const out = [];
    for (const item of ordered) {
      const activeWaves = [...new Set(item.layer.waves.map(Number).filter((w) => waveSet.has(w)))].sort((a, b) => a - b);
      if (activeWaves.length === 0) continue;
      const branch = `${intBranch}-l${item.index}`;
      const name = typeof item.layer.name === 'string' ? item.layer.name.trim() : '';
      out.push({
        index: item.index,
        ...(name ? { name } : {}),
        waves: activeWaves,
        wave: activeWaves[activeWaves.length - 1],
        branch,
        base: prevBase,
      });
      prevBase = branch;
    }
    return out;
  }

  const waves = Array.from(waveSet).sort((a, b) => a - b);
  let prevBase = baseBranch;
  return waves.map((wave) => {
    const branch = layerBranchName(intBranch, wave);
    const layer = { wave, branch, base: prevBase };
    prevBase = branch;
    return layer;
  });
}

/** Formats a task commit message using repo conventions without `relie(batch):` prefix. */
export function formatTaskCommitMessage({ title = '', integrationBranch = '' } = {}) {
  const cleanTitle = String(title ?? '').trim() || 'apply batch task changes';
  const ticketMatch = TICKET_RE.exec(`${integrationBranch} ${cleanTitle}`);
  const ticket = ticketMatch ? ticketMatch[1] : '';
  const prefix = integrationBranch.startsWith('fix/') ? 'fix' : integrationBranch.startsWith('chore/') ? 'chore' : 'feat';
  if (ticket && !cleanTitle.includes(ticket)) {
    return `${prefix}(${ticket}): ${cleanTitle}`;
  }
  return `${prefix}: ${cleanTitle}`;
}

const WAKE_MAX_FAILING = 5;
const WAKE_ERROR_CHARS = 160;

/**
 * Builds the prompt that wakes the source session once a batch settles: status line, task
 * counts, up to 5 failing tasks (errors clipped to 160 chars), the integration branch, and an
 * instruction to recommend exactly one follow-up `relie batch` command without running it.
 * @param {{ id?: number, title?: string, status?: string, integrationBranch?: string, integration_branch?: string, tasks?: Array<{ id?: number, wave?: number, title?: string, status?: string, error?: string | null }> }} batch
 * @returns {string}
 */
export function buildBatchWakePrompt(batch) {
  const id = batch?.id ?? '?';
  const title = oneLineTitle(batch?.title) || 'untitled';
  const status = String(batch?.status ?? '').trim().toLowerCase() || 'unknown';
  const summary = summarizeBatch(batch);
  const tasks = Array.isArray(batch?.tasks) ? batch.tasks : [];
  const statusOf = (t) => String(t?.status ?? '').trim().toLowerCase();
  const countOf = (st) => tasks.filter((t) => statusOf(t) === st).length;
  const failedCount = countOf('failed');
  const conflictCount = countOf('conflict');
  const cancelledCount = countOf('cancelled');

  const lines = [
    `Batch #${id} (${title}) is ${status}.`,
    `Tasks: ${summary.completed} done, ${failedCount} failed, ${conflictCount} conflict, ${cancelledCount} cancelled (of ${tasks.length}).`,
  ];

  const failing = tasks.filter((t) => {
    const st = statusOf(t);
    return st === 'failed' || st === 'conflict';
  });
  if (failing.length > 0) {
    lines.push('', 'Failing tasks:');
    for (const t of failing.slice(0, WAKE_MAX_FAILING)) {
      const wave = Number.isFinite(t?.wave) ? t.wave : 1;
      const taskTitle = oneLineTitle(t?.title) || 'untitled';
      const err = oneLineTitle(t?.error);
      const errText = err ? ` — ${truncateChars(err, WAKE_ERROR_CHARS)}` : '';
      lines.push(`- #${t?.id ?? '?'} [W${wave}] ${taskTitle} (${statusOf(t)})${errText}`);
    }
    if (failing.length > WAKE_MAX_FAILING) {
      lines.push(`- …and ${failing.length - WAKE_MAX_FAILING} more`);
    }
  }

  const branch = String(batch?.integrationBranch ?? batch?.integration_branch ?? '').trim();
  const intWt = String(batch?.integrationWorktree ?? batch?.integration_worktree ?? '').trim();
  const base = String(batch?.baseBranch ?? batch?.base_branch ?? '').trim();
  lines.push('', `Integration branch: ${branch || '(none)'}`);
  if (intWt) lines.push(`Integration worktree: ${intWt}`);
  if (base) lines.push(`Base branch: ${base}`);

  if (status === 'completed') {
    lines.push(
      '',
      'Audit and patch instructions:',
      `1. Work inside the integration worktree (${intWt || 'assigned worktree'}), NOT the main checkout.`,
      `2. Review the diff against ${base || 'base'} and check each task's expectedOutcome and ownedFiles.`,
      '3. Run each task verification plus the repo build/tests.',
      `4. Patch any failures and commit fixes on ${branch || 'the integration branch'}.`,
      `5. Report results and stop — do NOT merge into ${base || 'base'}, do NOT push and do NOT open a PR (Relie does that).`,
    );
  } else if (status === 'blocked') {
    lines.push(
      '',
      'Blocked batch instructions: resolve failed or conflicted tasks in the integration worktree (cap automatic fix rounds at 2, then ask the user).',
    );
  }

  // A `pr` batch lands by pushing its branch and opening a pull request instead of merging locally.
  const landCommand = batch?.finish === 'pr' ? `relie batch pr ${id}` : `relie batch merge ${id}`;
  lines.push(
    '',
    `Summarize the outcome for the user and recommend ONE of \`${landCommand}\`, ` +
      `\`relie batch review ${id}\`, \`relie batch resolve ${id}\`, or \`relie batch fix ${id}\`. ` +
      'Do not run the command yourself.',
  );
  return lines.join('\n');
}

/**
 * Prompt rule instructing batch reviewers to emit a machine-parseable final verdict line.
 */
export const REVIEW_RESULT_RULE =
  'End your response with a final line in the exact format `RESULT: <TOKEN>`, ' +
  'where `<TOKEN>` is one of `APPROVE`, `APPROVE_WITH_NOTES`, or `NEEDS_FIX`.';

const PASSING_REVIEW_RESULTS = new Set(['APPROVE', 'APPROVE_WITH_NOTES']);

/**
 * Parses the final `RESULT: <TOKEN>` line from a batch review response.
 * Only `APPROVE` and `APPROVE_WITH_NOTES` pass (`verdict: 'pass'`); all other
 * tokens or missing/unparseable results map to `verdict: 'needs_fix'`.
 * @param {string} text
 * @returns {{ result: string | null, verdict: 'pass' | 'needs_fix', pass: boolean }}
 */
export function parseReviewResult(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let result = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = /^(?:[*_`>\-\s]*)RESULT\s*:\s*[*_`]*([A-Za-z][A-Za-z0-9_]*)/i.exec(lines[i].trim());
    if (match) {
      result = match[1].toUpperCase();
      break;
    }
  }
  const pass = result !== null && PASSING_REVIEW_RESULTS.has(result);
  return {
    result,
    verdict: pass ? 'pass' : 'needs_fix',
    pass,
  };
}
