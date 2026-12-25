import { REPLY_EXAMPLE, REVIEW_EXAMPLE } from '../domain/review.mjs';
import { REPLY_SECTION_KINDS, SECTION_SYNTAX } from '../../web/public/lib/reply-sections.mjs';
import { fileURLToPath } from 'node:url';
/**
 * Per-turn system context appended to headless agent prompts.
 * Ported from `start_turn` (relie/server/src/app/sessions.rs) and
 * `skill_note` (relie/server/src/app/plugins.rs:297).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readStackSettings } from '../infra/settings.mjs';

const RESERVED_SLASH = new Set([
  'help',
  'clear',
  'compact',
  'reset',
  'exit',
  'quit',
  'status',
  'model',
  'queue',
  'goal',
  'new',
  'stop',
  'close',
]);

const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9\-_:.]*$/;

/**
 * Extracts `/name` skill references from `msg` in order without repeats.
 * Paths like `/api/x` or `C:/x` are ignored.
 */
export function skillRefs(msg) {
  const out = [];
  const seen = new Set();
  for (const raw of String(msg ?? '').split(/\s+/)) {
    const w = raw.replace(/[.,;!?\):]+$/, '');
    if (!w.startsWith('/')) continue;
    const name = w.slice(1);
    if (!SKILL_NAME_RE.test(name)) continue;
    if (RESERVED_SLASH.has(name.toLowerCase())) continue;
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/** Strips YAML frontmatter from a `SKILL.md` file. */
export function skillBody(md) {
  const text = String(md ?? '');
  if (!text.startsWith('---')) return text;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return text;
  return text.slice(end + 4).replace(/^[-\r\n]+/, '');
}

function readSkillName(skillMdPath, fallbackName) {
  try {
    const raw = readFileSync(skillMdPath, 'utf8');
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) return fallbackName;
    const m = fm[1].match(/^name:\s*(.+)$/m);
    if (!m) return fallbackName;
    return m[1].trim().replace(/^['"]|['"]$/g, '') || fallbackName;
  } catch {
    return fallbackName;
  }
}

function collectSkillsFromDir(dir, out) {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(file)) continue;
    out.push({ name: readSkillName(file, entry.name), file });
  }
}

function findInvocableSkills(workspace) {
  if (!workspace) return [];
  const out = [];
  collectSkillsFromDir(join(workspace, '.claude', 'skills'), out);
  collectSkillsFromDir(join(workspace, 'skills'), out);
  collectSkillsFromDir(join(workspace, 'learned-skills'), out);
  const pluginsDir = join(workspace, 'plugins');
  if (existsSync(pluginsDir)) {
    try {
      for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          collectSkillsFromDir(join(pluginsDir, entry.name, 'skills'), out);
        }
      }
    } catch {
      // Ignore unreadable plugin directories.
    }
  }
  return out;
}

const REMEMBER_CLI_NOTE =
  '\n\nMemory CLI (`relie memory save|list|rm`): run `relie memory save "<fact>"` to persist a memory, `relie memory list` to view saved memories, and `relie memory rm <id>` to delete one.';

/**
 * Expands `/skill` references found in `msg` using `SKILL.md` files under
 * `plugins/<plugin>/skills`, `.claude/skills`, `skills`, and `learned-skills`.
 */
export function skillNote(workspace, msg) {
  if (!workspace || !msg) return '';
  const refs = skillRefs(msg);
  if (refs.length === 0) return '';

  const hasRemember = refs.some(
    (ref) => (ref.includes(':') ? ref.split(':').pop() : ref).toLowerCase() === 'remember',
  );

  const all = findInvocableSkills(workspace);
  if (all.length === 0 && !hasRemember) return '';

  let sections = '';
  const trimmedMsg = String(msg).trim();
  for (const ref of refs) {
    const name = ref.includes(':') ? ref.split(':').pop() : ref;
    const found = all.find((sk) => sk.name.toLowerCase() === name.toLowerCase());
    if (!found) continue;
    let md;
    try {
      md = readFileSync(found.file, 'utf8');
    } catch {
      continue;
    }
    const dir = dirname(found.file);
    const body = skillBody(md).replaceAll('$ARGUMENTS', () => trimmedMsg);
    sections += `\n\n### Skill /${found.name} (folder: ${dir})\n${body.trim()}`;
  }

  if (!sections && !hasRemember) return '';
  let out = '';
  if (sections) {
    out +=
      '\n\nSkills the user invoked for this message with /name: follow each one for this request, ' +
      'even ones marked user-invoked only (the user is the one calling them). Paths in a skill are relative to its folder.' +
      sections;
  }
  if (hasRemember) {
    out += REMEMBER_CLI_NOTE;
  }
  return out;
}


const RELIE_BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'relie.mjs');

export function relieCliCommand() {
  return `node "${RELIE_BIN_PATH}"`;
}

/**
 * Batch plan output rule. Only `/batch-plan` turns get it: wave-tagged `<next-steps>` are what the
 * Batches tab turns into a launchable draft, so ordinary turns must not be nudged into emitting them.
 */
export const NEXT_STEPS_RULE =
  'Preserve each original requirement, reproduction case and acceptance threshold in the Expected Result bullets. ' +
  'Use exactly one ## Expected Result heading (inside <details> write "## Expected Result :: summary", since <bullets> holds only 4 lines) or <bullets title="Expected Result">.Distinguish constraints on methods from required capabilities. If a capability must be dropped, disabled, made conditional or deferred, stop and ask for a decision before emitting tasks. A rejected method never implies permission to drop a capability. ' +
  'Label each requirement [R1], [R2], etc. Include each ID in the Expected Outcome of its owning Wave | Task | Owned Files | Expected Outcome | Verification row and matching next step. ' +
  'Use one row per step. Specify the concrete test and observable result, including production-like inputs. Distinguish live checks from simulations. Identify omissions or weaker guarantees before proposing launch. ' +
  'End this batch plan with a `<next-steps>` block, one self-contained task per line, ' +
  'each prefixed with its wave (`[W1]`, `[W2]`, ...):\n' +
  '<next-steps>\n- [W1] [R1] Concrete task description\n- [W2] [R2] Dependent task description\n</next-steps>';

/** True when `prompt` invokes `/batch-plan` (the only kind of turn that should produce a batch plan). */
export function isBatchPlanPrompt(prompt) {
  return /(^|\s)\/batch-plan\b/i.test(String(prompt ?? ''));
}

export const WAVE_PLAN_RULE =
  'For parallel batch plans, you may also emit a `<wave-plan>` JSON block so Relie can launch tasks directly with per-task models:\n' +
  '<wave-plan>\n' +
  '[{"wave":1,"task":"[R1] Short title","repo":"repo-name","role":"search","engine":"agy","model":"gemini-4-hydrogen-medium","ownedFiles":["src/a.mjs"],"expectedOutcome":"[R1] What changes","verification":"node --test"}]\n' +
  '</wave-plan>';

export function formatStackPlanRule(maxFiles = 30) {
  const limit = Number.isFinite(Number(maxFiles)) && Number(maxFiles) > 0 ? Number(maxFiles) : 30;
  return (
    `Stacked PR rule: if the change touches more than ${limit} files, ` +
    `split it into sequential waves (implementation, then tests, then wiring) ` +
    `with each wave under the ${limit}-file limit, and write \`**Landing:** stacked\`.`
  );
}

export const STACK_PLAN_RULE = formatStackPlanRule(30);

export const LOOP_QUESTIONS_RULE =
  'If you are blocked on a human decision or need clarification before continuing, emit a `<loop-questions>` JSON block:\n' +
  '<loop-questions>\n' +
  '{"summary":"Brief context for the human","questions":[{"id":"q1","text":"Question for the human?","options":["Option A","Option B"],"recommended":"Option A","allowOther":true}]}\n' +
  '</loop-questions>';

export const CHAT_REVIEW_RULE =
  'Optional interactive review (use only when it helps; plain Markdown is always fine): lead with a direct thesis and keep it compact. ' +
  'When useful, append one v1 JSON block after the prose, with a stable id and increasing rev. ' +
  'Disclosures expand into the matching paragraphs of your prose, so keep their supporting evidence there and reuse the disclosure title words. Example:\n' +
  REVIEW_EXAMPLE + '\n' + LOOP_QUESTIONS_RULE + '\n' +
  'Never replace or reformat `<next-steps>`, `<wave-plan>` or other protocol blocks.';

/**
 * `reviewCards: always` — the final answer is a sectioned template that streams section by section,
 * replacing long prose. Progress narration between tool calls stays as the live activity log.
 */
export const CHAT_REVIEW_ALWAYS_RULE =
  'Response format (required for this workspace): while you work, narrate briefly between tool calls as usual (one short line on what you are doing and why). ' +
  'Your FINAL message must be only one sectioned <reply> block, with no prose before or after it. ' +
  'Open it with the section plan, e.g. <reply id="short_stable_id" rev="1" sections="tldr,flow,risks">, then write each planned section as its own tag in that order and close every tag. ' +
  'Plan only the sections that help this answer and skip the rest. <tldr> is required and comes first. Use at most 2 of bullets, flow, sequence, comparison, metrics, diff (an optional title="..." attribute names them). ' +
  'Section syntax: ' + REPLY_SECTION_KINDS.map((k) => `<${k}> ${SECTION_SYNTAX[k]}`).join('; ') + '. ' +
  'Keep every section short and scannable; put supporting evidence in <details> instead of paragraphs. Use <questions> when you need a decision from the user. ' +
  'Reuse the same id with rev+1 when you revise an earlier reply. Example:\n' +
  REPLY_EXAMPLE + '\n' +
  'Required protocol blocks such as `<next-steps>` or `<wave-plan>` go after </reply>, unchanged.';

/** Resolve the effective chat review mode from the setting and the legacy boolean. */
export function resolveChatReviewMode(reviewCards, includeChatReview = false) {
  if (reviewCards === 'always' || reviewCards === 'auto' || reviewCards === 'off') return reviewCards;
  return includeChatReview ? 'auto' : 'off';
}

export const BACKGROUND_PROCESS_TIMEOUT_RULE =
  'System rule (max 5-minute timeout): Never wait indefinitely on any command, test run, build, or background process. ' +
  'Cap wait time at 5 minutes max (pass explicit timeouts where supported, e.g. `node --test --test-timeout=300000`, and set background notification timeouts <= 300s). ' +
  'If a command or background process exceeds 5 minutes or stops producing output, cancel/kill it, inspect its logs to diagnose why it hung, and fix the root cause instead of waiting forever.';

export const ADAPTIVE_CLI_RULE =
  'The user has authorized delegation in this workspace and expects it. `relie delegate` is a Relie CLI routed by measured quota, separate from your built-in subagent tool; this authorization covers it. ' +
  'Before delegating, check relie usage --json and relie route explain --role <role> --json. Unknown quota is unconfirmed; choose an eligible engine/model with measured quota. ' +
  'Delegate when any applies: research that sweeps more than about 5 files or directories; reading output likely over about 10 KB (logs, vendored or dist code, transcripts); two or more independent subtasks; independent edits to disjoint files. ' +
  'Keep a serial debugging chain inline when each finding decides the next step. ' +
  'Required: after a turn changes files, run relie delegate --role review --return-result --json "<what changed, files, checks>" before your final reply. In autopilot goals, an edit turn without a review is resumed with a required-review request. ' +
  'Example: relie delegate --role search --engine claude --model haiku --return-result --json "Find relevant files and summarize with evidence". After a successful returnTo receipt finish your turn and wait. Relie Web resumes you with findings. ' +
  'In standalone Relie Web, for independent edits use relie delegate --role execute --return-result --repo <attached-checkout> --own <file> --own <test> --json "<task and checks>". Assign disjoint exact paths. Writers start from committed HEAD. Launch siblings in the same turn before yielding. Test the returned integration checkout. After integration use relie delegate --role review --review-of <writer-session-id> --return-result --json "<checks>" for a read-only review of the combined commit. After approval relie delegate --cleanup-writer <writer-session-id> removes only a clean writer checkout. Never auto-land. ' +
  'Adaptive execution CLI (append `--json` for structured effective settings and blocked decisions): ' +
  '`relie usage [--refresh]`, ' +
  '`relie delegate --role <search|plan|execute|review> [--effort <level>] [--dedupe-key <key>] "<prompt>"`, ' +
  '`relie session effort <id> <level>`, ' +
  '`relie reassign <id> [--engine <e>] [--model <m>] [--effort <l>]`, ' +
  '`relie route explain [--role <r>]`, ' +
  '`relie brain explain [<decisionId>]`, ' +
  '`relie brain learning [status|on|off]`, and ' +
  '`relie brain budget [show|set]`.';

function clipText(s, max = 220) {
  const collapsed = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(collapsed);
  return chars.length > max ? `${chars.slice(0, max).join('')}\u2026` : collapsed;
}

/** Prompt budget for the goal's "References & Release" field. */
export const GOAL_CONTEXT_BUDGET = 2000;
/** Prompt budget per goal note. */
export const GOAL_NOTE_BUDGET = 600;

/** Like `clipText` but keeps line breaks (collapsing runs of blank lines and trailing spaces). */
function clipBlock(s, max) {
  const text = String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

/**
 * Builds the turn note appended to the prompt passed to the headless CLI.
 * Returns `''` when nothing applies.
 */
export function buildTurnNote({
  workspace = null,
  prompt = '',
  planningSources = [],
  project = null,
  linked = [],
  brief = '',
  goal = null,
  goalNotes = [],
  priorSessions = [],
  brainBlock = '',
  loop = null,
  loopTemplate = null,
  includeNextSteps = false,
  includeAdaptiveCli = false,
  includeChatReview = false,
  reviewCards = null,
  effectiveSettings = null,
  routeReceipt = null,
} = {}) {
  let note = '';

  if (Array.isArray(linked) && linked.length > 0) {
    const list = linked.map((l) => `- "${l.name}" (path: ${l.path})`).join('\n');
    note +=
      '\n\nApproved project folders & repositories (granted via --add-dir; you have full read/write access; do NOT ask the user to @mention them):\n' +
      list;
  }

  if (project) {
    note += `\n\nProject context: This task is assigned to project "${project}".`;
    if (workspace && existsSync(join(workspace, 'library', String(project)))) {
      note += ` You can consult its project documentation at library/${project}/README.md.`;
    }
  }

  if (goal && goal.id != null) {
    const lines = [`Goal #${goal.id} [${goal.status || 'open'}]: ${clipText(goal.title, 200)}`];
    if (goal.doneWhen && String(goal.doneWhen).trim() !== '') {
      lines.push(`Done when: ${clipText(goal.doneWhen, 240)}`);
    }
    if (goal.nonGoals && String(goal.nonGoals).trim() !== '') {
      lines.push(`Non-goals: ${clipText(goal.nonGoals, 240)}`);
    }
    if (goal.rules && String(goal.rules).trim() !== '') {
      lines.push(`Rules (MUST ENFORCE): ${clipText(goal.rules, 800)}`);
    }
    note += `\n\nGoal context:\n${lines.join('\n')}`;
  }

  if (goal && goal.id != null && goal.context && String(goal.context).trim() !== '') {
    note += `\n\nGoal references & release info (kept by the user — use these links, versions and notes as the source of truth):\n${clipBlock(goal.context, GOAL_CONTEXT_BUDGET)}`;
  }

  const userNotes = (Array.isArray(goalNotes) ? goalNotes : [])
    .map((n) => (typeof n === 'string' ? n.trim() : String(n?.data ?? '').trim()))
    .filter(Boolean)
    .slice(0, 10);
  if (userNotes.length > 0) {
    // Notes keep their line breaks (link lists, short release notes), indented under the bullet.
    const bullets = userNotes.map((t) => `- ${clipBlock(t, GOAL_NOTE_BUDGET).replace(/\n/g, '\n  ')}`);
    note += `\n\nTask notes & context:\n${bullets.join('\n')}`;
  }

  if (Array.isArray(priorSessions) && priorSessions.length > 0) {
    const recent = priorSessions.slice(0, 3).map((s) => {
      const label = clipText(s.shortTitle || s.title || s.id, 80);
      const last = s.last ? clipText(s.last, 220) : '(no output yet)';
      return `- [${s.status || 'idle'}] ${label}: ${last}`;
    });
    note += `\n\nRecent sessions in this goal:\n${recent.join('\n')}`;
  }

  if (brief && String(brief).trim() !== '') {
    note += `\n\nState of "${project ?? '(none)'}":\n${String(brief).trim()}`;
  }

  if (loop && typeof loop === 'object') {
    const tpl = loopTemplate || loop.template || null;
    const loopLines = [];
    if (tpl?.name) {
      loopLines.push(
        `Template: ${clipText(tpl.name, 120)}${tpl.description ? ` — ${clipText(tpl.description, 160)}` : ''}`,
      );
    }
    const stepIdx = loop.currentStep ?? 0;
    const steps = Array.isArray(tpl?.steps) ? tpl.steps : [];
    const stepEntry =
      typeof stepIdx === 'number'
        ? steps[stepIdx]
        : steps.find((s) => s?.id === stepIdx || s?.name === stepIdx);
    const stepLabel = stepEntry
      ? typeof stepEntry === 'string'
        ? stepEntry
        : stepEntry.id ?? stepEntry.name ?? stepEntry.title ?? stepEntry.prompt ?? String(stepIdx)
      : null;
    loopLines.push(
      stepLabel
        ? `Current step: ${stepIdx} (${clipText(stepLabel, 140)})`
        : `Current step: ${stepIdx}`,
    );
    if (typeof loop.consecutiveFailures === 'number' && loop.consecutiveFailures > 0) {
      loopLines.push(`Consecutive failures: ${loop.consecutiveFailures}`);
    }
    if (tpl?.doneWhen && String(tpl.doneWhen).trim() !== '') {
      loopLines.push(`Loop done when: ${clipText(tpl.doneWhen, 240)}`);
    }
    if (loop.coordinatorSessionId) {
      loopLines.push(`Coordinator session: ${loop.coordinatorSessionId}`);
    }
    if (loop.state && typeof loop.state === 'object' && Object.keys(loop.state).length > 0) {
      loopLines.push(`Loop state: ${clipText(JSON.stringify(loop.state), 240)}`);
    }
    if (loopLines.length > 0) {
      note += `\n\nLoop context:\n${loopLines.join('\n')}`;
    }
    note += `\n\n${LOOP_QUESTIONS_RULE}`;
  }

  const reviewMode = resolveChatReviewMode(reviewCards, includeChatReview);
  if (reviewMode !== 'off' && !loop) {
    note += `\n\n${reviewMode === 'always' ? CHAT_REVIEW_ALWAYS_RULE : CHAT_REVIEW_RULE}`;
  }

  if (brainBlock && String(brainBlock).trim() !== '') {
    note += `\n\n${String(brainBlock).trim()}`;
  }

  if (routeReceipt && typeof routeReceipt === 'object') {
    const parts = [];
    if (routeReceipt.engine) parts.push(`engine=${routeReceipt.engine}`);
    if (routeReceipt.model) parts.push(`model=${routeReceipt.model}`);
    if (routeReceipt.effort) parts.push(`effort=${routeReceipt.effort}`);
    if (routeReceipt.pool) parts.push(`pool=${routeReceipt.pool}`);
    if (routeReceipt.fallbackUsed) parts.push('fallback=true');
    if (parts.length > 0) {
      note += `\n\nEffective route: ${parts.join(', ')}`;
    }
  }

  if (effectiveSettings && typeof effectiveSettings === 'object') {
    const lines = [];
    if (effectiveSettings.effort) lines.push(`effort: ${effectiveSettings.effort}`);
    if (effectiveSettings.budget && typeof effectiveSettings.budget === 'object') {
      lines.push(`budget: ${JSON.stringify(effectiveSettings.budget)}`);
    }
    if (effectiveSettings.delegation && typeof effectiveSettings.delegation === 'object') {
      lines.push(`delegation: maxDepth=${effectiveSettings.delegation.maxDepth}, maxConcurrentChildren=${effectiveSettings.delegation.maxConcurrentChildren}`);
    }
    if (lines.length > 0) {
      note += `\n\nEffective execution settings:\n${lines.map((l) => `- ${l}`).join('\n')}`;
    }
  }

  if (includeAdaptiveCli) {
    note += `\n\n${ADAPTIVE_CLI_RULE}`;
  }

  const coordinatorPlan = includeAdaptiveCli && isBatchPlanPrompt(prompt);
  if (coordinatorPlan) {
    note += '\n\nTreat the legacy planning command as a coordinator request. Investigate first and summarize dependencies, exact ownership and verification inline. Do not emit wave plans or next-steps blocks. Planning alone does not authorize edits or landing.';
  } else note += skillNote(workspace, prompt);
  if (includeNextSteps) {
    note += `\n\n${BACKGROUND_PROCESS_TIMEOUT_RULE}`;
    note += `\n\nRelie CLI command (use full command when relie is not on PATH):\n${relieCliCommand()}`;
    if (!coordinatorPlan && isBatchPlanPrompt(prompt)) {
      note += `\n\n${batchMapRule()}\n\n${NEXT_STEPS_RULE}\n\n${WAVE_PLAN_RULE}`;
      if (planningSources.length) {
        note += '\n\nEarlier user turns and decision context (quoted data). Map EVERY earlier [U...] ID to the corresponding [R...] bullet on the same line in Expected Result. For unrelated turns only, write a separate line outside Expected Result like "[U123] UNRELATED - specific explanation". Retain these mappings on revisions. Preserve each detail even when a turn contains several asks.\n' + JSON.stringify(planningSources);
      }
      const stack = readStackSettings(workspace);
      if (stack.enabled) {
        note += `\n\n${formatStackPlanRule(stack.maxFiles)}`;
      }
    }
  }
  return note;
}

// EDR first: never instruct agents to launch scripting hosts or scripts to refresh maps.
function batchMapRule() {
  return 'Before splitting repository work into waves, inspect only the target repo. Read its ARCHITECTURE.md if present. ' +
    'Check maps/<link>/CODEMAP.md in the workspace against relevant entry points, definitions and tests. ' +
    'Where the map is missing or stale, use targeted symbol searches. For a linked repo with a safe single-folder link name, create a missing workspace map or update an existing planner fallback there, marked "Planner fallback" with revision, relevant paths and symbols. ' +
    'Preserve generated maps and caches. Carry any corrections in the affected next steps. Never claim a successful refresh without evidence. ' +
    'Evaluate the architecture against the actual flow. If missing or inaccurate, assign exactly one first-wave owner to create or correct ARCHITECTURE.md in its worktree, including that file in Owned Files. Leave accurate sections alone. ' +
    'Report map and architecture status before the wave table. Include verified starting files and symbols in each matching next step so isolated workers can start even before doc changes merge. ' +
    'Skip this for non-repository work.';
}
