/**
 * Unified hook adapter for Claude Code, Antigravity CLI (`agy`), and OpenAI Codex CLI (`codex`),
 * plus portable approved-only export/import and in-session distillation prompt builder.
 *
 * Critical differences handled here:
 *  - Claude Code: UserPromptSubmit -> `hookSpecificOutput.additionalContext`;
 *                 PreToolUse -> `hookSpecificOutput.permissionDecision` ('allow'|'deny').
 *  - Antigravity (`agy`): PreInvocation -> `systemMessage` (omitted when empty to prevent history bloat);
 *                         PreToolUse -> explicit `{ decision: 'allow' | 'deny', reason }`
 *                         (because `{}` denies in `agy` CLI).
 *  - OpenAI Codex (`codex` / `chatgpt`): Claude-compatible UserPromptSubmit/PreToolUse/Stop events,
 *                         reading `session_id` or `thread_id`.
 */

export const EXPORT_SCHEMA_VERSION = 2;

export function normalizeHookEngine(engine) {
  const raw = String(engine ?? 'claude').trim().toLowerCase();
  if (raw === 'agy') return 'agy';
  if (raw === 'codex' || raw === 'chatgpt' || raw === 'openai') return 'codex';
  return 'claude';
}

/**
 * Normalizes raw stdin JSON from Claude Code, Antigravity CLI, or Codex CLI hooks.
 * @param {'claude' | 'agy' | 'codex'} engine
 * @param {object} raw
 */
export function normalizeHookInput(engine, raw = {}) {
  const eng = normalizeHookEngine(engine);
  const payload = raw && typeof raw === 'object' ? raw : {};

  if (eng === 'agy') {
    const rawEvent = String(payload.hook_event_name ?? payload.event ?? '').trim();
    const event =
      rawEvent === 'PreInvocation'
        ? 'pre'
        : rawEvent === 'PreToolUse'
          ? 'gate'
          : rawEvent === 'Stop'
            ? 'post'
            : rawEvent.toLowerCase();
    const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {};
    return {
      engine: 'agy',
      event,
      sessionId: payload.conversationId ?? payload.session_id ?? null,
      prompt: String(payload.prompt ?? payload.userMessage ?? payload.message ?? ''),
      toolName: String(toolCall.name ?? payload.tool_name ?? ''),
      toolInput: toolCall.args ?? payload.tool_input ?? {},
      cwd: payload.cwd ?? payload.workspace ?? null,
      transcriptPath: payload.transcript_path ?? payload.transcriptPath ?? null,
    };
  }

  const rawEvent = String(payload.hook_event_name ?? payload.event ?? '').trim();
  const event =
    rawEvent === 'UserPromptSubmit'
      ? 'pre'
      : rawEvent === 'PreToolUse'
        ? 'gate'
        : rawEvent === 'Stop'
          ? 'post'
          : rawEvent.toLowerCase();
  return {
    engine: eng,
    event,
    sessionId: payload.session_id ?? payload.thread_id ?? null,
    prompt: String(payload.prompt ?? ''),
    toolName: String(payload.tool_name ?? ''),
    toolInput: payload.tool_input ?? {},
    cwd: payload.cwd ?? null,
    transcriptPath: payload.transcript_path ?? payload.transcriptPath ?? null,
  };
}

/**
 * Formats a brain hook decision into the exact JSON schema expected by Claude Code, `agy`, or `codex`.
 */
export function formatHookOutput(engine, event, { block = '', blocked = false, reason = null } = {}) {
  const eng = normalizeHookEngine(engine);

  if (event === 'gate') {
    if (eng === 'agy') {
      // Always emit explicit `decision` because `{}` denies in agy CLI.
      return blocked
        ? { decision: 'deny', reason: reason || 'Blocked by Relie brain gate' }
        : { decision: 'allow' };
    }
    if (eng === 'codex') {
      const denyReason = reason || 'Blocked by Relie brain gate';
      return blocked
        ? {
            decision: 'block',
            reason: denyReason,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denyReason,
            },
          }
        : {};
    }
    return blocked
      ? {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason || 'Blocked by Relie brain gate',
          },
        }
      : {};
  }

  if (event === 'pre') {
    const cleanBlock = String(block ?? '').trim();
    if (!cleanBlock) return {};
    if (eng === 'agy') {
      return { systemMessage: cleanBlock };
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: cleanBlock,
      },
    };
  }

  // `post` (Stop) — advisory only, never hard-blocks by default.
  return {};
}

/**
 * Builds a distillation prompt to run inside the user's existing Claude/`agy` session
 * (no separate API key required).
 */
// Corrections are stored up to 1200 chars; show all of it. The decisive lesson is often at the END
// of a long pushback (after "but", in caps), so truncating the correction loses exactly what matters.
const DISTILL_CORRECTION_CHARS = 1200;
const DISTILL_PROMPT_CHARS = 500;
const DISTILL_REPLY_CHARS = 600;

function oneLine(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function isSuggestionRedirectCase(c) {
  const category = String(c?.category ?? '').trim().toLowerCase();
  const source = String(c?.signalSource ?? c?.signal_source ?? '').trim().toLowerCase();
  return category === 'suggestion_redirect' || source === 'suggestion_redirect';
}

function tryParseJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatRedirectOptions(raw) {
  if (Array.isArray(raw)) {
    const items = raw.map((opt) => oneLine(opt, 160)).filter(Boolean);
    return items.length > 0 ? items.map((opt) => `"${opt}"`).join(' | ') : '';
  }
  if (typeof raw === 'string') return oneLine(raw, DISTILL_REPLY_CHARS);
  return '';
}

function extractSuggestionRedirectDetails(c) {
  const replyRaw = c.replyNExcerpt ?? c.reply_n_excerpt ?? '';
  const replyObj = tryParseJsonObject(replyRaw);
  const meta =
    c.suggestion && typeof c.suggestion === 'object'
      ? c.suggestion
      : c.meta && typeof c.meta === 'object'
        ? c.meta
        : null;

  const question = c.question ?? c.questionText ?? meta?.question ?? replyObj?.question ?? replyObj?.text ?? '';
  const options = c.options ?? meta?.options ?? replyObj?.options ?? null;
  const recommended = c.recommended ?? meta?.recommended ?? replyObj?.recommended ?? '';
  const instead = c.correctionText ?? c.correction_text ?? '';

  return {
    question: question ? oneLine(question, DISTILL_PROMPT_CHARS) : '',
    optionsText: formatRedirectOptions(options),
    recommended: recommended ? oneLine(recommended, 240) : '',
    instead: oneLine(instead, DISTILL_CORRECTION_CHARS),
    hasStructuredReply: Boolean(replyObj && ('options' in replyObj || 'recommended' in replyObj)),
    replyRaw,
  };
}

export const DISTILL_INSTRUCTIONS = [
  'You are distilling HOW this user wants an AI agent to think and work, from moments where they pushed back on it.',
  'The aim is NOT to record what the conversation was about. Find the reasoning failure behind each pushback and turn it',
  'into a principle that would have prevented it on ANY task, in any domain.',
  '',
  'Method (think it through silently; output only JSON):',
  '1. Read each session as an arc: what the user asked, what the agent replied, how the user pushed back. Read the WHOLE',
  '   correction: the key point is often at the end, after "but", or in CAPS, not in the first sentence.',
  '2. For every pushback, ask "why did the agent produce that reply?" and keep asking until the answer no longer mentions the',
  '   subject matter. That answer is the root cause. Typical root causes: answered the literal request instead of the',
  '   underlying goal; stayed at surface/textbook level; gave labels or option lists without mechanics or a worked example;',
  '   did not infer intent or anticipate the next step; optimised the wrong objective; ignored a constraint the user cares',
  '   about (cost, credentials, who the end users are); scattered work across artifacts; produced something static or',
  '   generic when the user wanted something that works and adapts.',
  '3. One pushback often holds several distinct lessons. Extract each one separately; never let the first sentence crowd out',
  '   the rest. Also look across sessions for the same root cause and merge those into one stronger principle.',
  '4. GLOBAL entries must be domain-free. Their title, body and keywords must make sense on an unrelated task (a database',
  '   migration, a marketing page, a trip plan). Words naming the session\'s subject or product are forbidden there. Use the',
  '   session only in `applies`, as one of at least two examples from different domains.',
  '5. Decisions and preferences that only make sense for one goal (product choices, stack, scope, constraints) are still',
  '   valuable: emit them with "scope":"goal" and that goal\'s id. Never promote them to global.',
  '6. Triggers for global entries describe the SITUATION (research, plan, design, propose, options, evaluate, architecture,',
  '   recommend, explain, review), never the subject. Set "always": true only for a core working-style principle that applies',
  '   to nearly every substantive task (at most 2 per run).',
  '7. If an existing item states the same principle, improve it via "updateId" and rewrite it to be MORE general, not more',
  '   topic-specific. If an existing item is topic-bound and your new principle subsumes it, list it in "supersedes".',
  '8. Every entry cites the caseIds whose text supports it. No invented lessons. Never include secrets, client code or file paths.',
  '',
  'Self-check before answering: for each global entry, delete the subject words from the session in your head. Does the rule',
  'still say something useful about thinking or working? If not, rewrite it or make it a goal entry.',
  '',
  'Limits: title <= 90 chars, body <= 300 chars, applies <= 240 chars.',
  'Return ONLY a JSON array (no prose):',
  '[{"rootCause":"why the agent failed, domain-free","updateId":null,"supersedes":[],"caseIds":[1],"scope":"global|goal|project",' +
    '"goalId":null,"kind":"rule|gotcha","title":"...","body":"...","applies":"example in domain A; example in domain B",' +
    '"doesNotApply":"...","triggers":{"keywords":[],"always":false}}]',
];

export function buildDistillPrompt(cases = [], existingItems = [], { goalTitles = {}, priorItemIds = [] } = {}) {
  if (!Array.isArray(cases) || cases.length === 0) {
    return '';
  }
  const lines = [...DISTILL_INSTRUCTIONS];

  const prior = new Set((Array.isArray(priorItemIds) ? priorItemIds : []).map(Number));
  if (Array.isArray(existingItems) && existingItems.length > 0) {
    lines.push('', 'Existing approved brain items (update via updateId, or list in supersedes):');
    // Items learned earlier from these same cases go first so they are never cut by the cap.
    const ordered = [...existingItems].sort((a, b) => Number(prior.has(Number(b.id))) - Number(prior.has(Number(a.id))));
    for (const item of ordered.slice(0, 40)) {
      const scope = item.goalId != null ? ` [goal:#${item.goalId}]` : item.loopId != null ? ` [loop:#${item.loopId}]` : ' [global]';
      const tag = prior.has(Number(item.id)) ? ' [LEARNED EARLIER FROM THESE CASES]' : '';
      lines.push(`- [B#${item.id}] (${item.kind})${scope}${tag} ${item.title}${item.body ? `: ${oneLine(item.body, 200)}` : ''}`);
    }
    if (prior.size > 0) {
      lines.push(
        'This is a RE-distillation. Items tagged LEARNED EARLIER came from these same cases, possibly with an older, shallower',
        'method. For each one: if your entry states the same lesson, improve it via updateId (do not create a parallel copy); if',
        'your entries cover it better or more generally, list it in supersedes. Do not re-emit a lesson that an existing item',
        'already states well; leave it out.',
      );
    }
  }

  // Group cases per session so the model sees each conversation as one arc, in order.
  const groups = new Map();
  for (const c of cases) {
    const key = c.sessionId ?? c.session_id ?? `manual-${c.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }

  const hasRedirectCases = cases.some(isSuggestionRedirectCase);
  if (hasRedirectCases) {
    lines.push(
      '',
      'For suggestion_redirect cases, the user bypassed the offered options and recommended choice and steered another way.',
      'Extract domain-free rules about what kind of option or recommendation the agent should have offered or avoided',
      '(do not copy subject-specific option labels into global rules; keep topic-specific choices scoped to the goal).',
    );
  }

  lines.push('', 'Correction cases, grouped by session:');
  for (const [key, group] of groups) {
    group.sort((a, b) => Number(a.id) - Number(b.id));
    const goalId = group.map((c) => c.goalId ?? c.goal_id).find((v) => v != null) ?? null;
    const project = group.find((c) => c.project)?.project ?? null;
    const goalTitle = goalId != null ? goalTitles[goalId] : null;
    const header = [
      String(key).startsWith('manual-') ? 'Manual case' : `Session ${key}`,
      goalId != null ? `goal #${goalId}${goalTitle ? ` "${oneLine(goalTitle, 80)}"` : ''}` : null,
      project ? `project ${project}` : null,
    ].filter(Boolean).join(' · ');
    lines.push('', `## ${header}`);
    for (const c of group) {
      const asked = c.promptNExcerpt ?? c.prompt_n_excerpt;
      const reply = c.replyNExcerpt ?? c.reply_n_excerpt;
      const correction = c.correctionText ?? c.correction_text ?? '';
      const redirect = isSuggestionRedirectCase(c);
      const caseLabel = c.category || (redirect ? 'suggestion_redirect' : 'steering');
      lines.push(`### Case #${c.id} [${caseLabel}, signals: ${(c.reasons ?? []).join(', ') || 'n/a'}]`);
      if (redirect) {
        const rd = extractSuggestionRedirectDetails(c);
        if (asked) lines.push(`User had asked: "${oneLine(asked, DISTILL_PROMPT_CHARS)}"`);
        if (rd.question) lines.push(`Question offered: "${rd.question}"`);
        lines.push(`Options offered: ${rd.optionsText || '(none recorded)'}`);
        lines.push(`Recommended option: ${rd.recommended ? `"${rd.recommended}"` : '(none recorded)'}`);
        if (!rd.hasStructuredReply && rd.replyRaw) {
          lines.push(`Agent reply (tail): "${oneLine(rd.replyRaw, DISTILL_REPLY_CHARS)}"`);
        }
        lines.push(`What the user did instead: "${rd.instead}"`);
      } else {
        if (asked) lines.push(`User had asked: "${oneLine(asked, DISTILL_PROMPT_CHARS)}"`);
        if (reply) lines.push(`Agent reply (tail): "${oneLine(reply, DISTILL_REPLY_CHARS)}"`);
        lines.push(`User pushback (full): "${oneLine(correction, DISTILL_CORRECTION_CHARS)}"`);
      }
    }
  }
  return lines.join('\n');
}

function positiveIntList(raw) {
  return Array.isArray(raw)
    ? Array.from(new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0)))
    : [];
}

/**
 * Extracts and normalizes a JSON array of distilled brain candidates from LLM text output.
 */
export function parseDistillResponse(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return [];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1].trim() : text;

  let parsed = null;
  const arrStart = candidate.indexOf('[');
  const arrEnd = candidate.lastIndexOf(']');
  if (arrStart !== -1 && arrEnd > arrStart) {
    try {
      parsed = JSON.parse(candidate.slice(arrStart, arrEnd + 1));
    } catch {
      parsed = null;
    }
  }
  if (!Array.isArray(parsed)) {
    const objStart = candidate.indexOf('{');
    const objEnd = candidate.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        const obj = JSON.parse(candidate.slice(objStart, objEnd + 1));
        if (Array.isArray(obj?.entries)) parsed = obj.entries;
        else if (Array.isArray(obj?.items)) parsed = obj.items;
        else if (obj && typeof obj === 'object' && typeof obj.title === 'string') parsed = [obj];
      } catch {
        parsed = null;
      }
    }
  }
  if (!Array.isArray(parsed)) {
    const preview = text.replace(/\s+/g, ' ').slice(0, 180);
    throw new Error(`Distill output did not contain a JSON array (received: "${preview}")`);
  }
  return parsed
    .filter((e) => e && typeof e === 'object' && typeof e.title === 'string' && e.title.trim())
    .map((e) => ({
      updateId: Number.isInteger(Number(e.updateId)) && Number(e.updateId) > 0 ? Number(e.updateId) : null,
      caseIds: positiveIntList(e.caseIds),
      supersedes: positiveIntList(e.supersedes),
      scope: ['global', 'goal', 'project'].includes(String(e.scope ?? '').trim().toLowerCase())
        ? String(e.scope).trim().toLowerCase()
        : null,
      goalId: Number.isInteger(Number(e.goalId)) && Number(e.goalId) > 0 ? Number(e.goalId) : null,
      rootCause: typeof e.rootCause === 'string' ? e.rootCause.trim().slice(0, 300) : '',
      kind: typeof e.kind === 'string' ? e.kind.trim().toLowerCase() : 'rule',
      title: e.title.trim().slice(0, 140),
      body: typeof e.body === 'string' ? e.body.trim().slice(0, 400) : '',
      applies: typeof e.applies === 'string' ? e.applies.trim().slice(0, 240) : '',
      doesNotApply: typeof e.doesNotApply === 'string' ? e.doesNotApply.trim().slice(0, 240) : '',
      triggers: e.triggers && typeof e.triggers === 'object' && !Array.isArray(e.triggers) ? e.triggers : {},
      project: typeof e.project === 'string' && e.project.trim() ? e.project.trim() : null,
      repo: typeof e.repo === 'string' && e.repo.trim() ? e.repo.trim() : null,
      stepKey: typeof e.stepKey === 'string' && e.stepKey.trim() ? e.stepKey.trim() : null,
    }));
}

/**
 * Builds a portable, versioned export payload containing ONLY approved distilled entries
 * (never raw turns, never `brain_cases`, never session/goal IDs).
 * @param {Array<object>} entries
 * @param {string} now
 * @param {{ scope?: 'global' | 'all' }} [options]
 */
export function buildPortableExport(entries = [], now = new Date().toISOString(), { scope = 'global' } = {}) {
  const effectiveScope = String(scope ?? 'global').trim().toLowerCase() === 'all' ? 'all' : 'global';
  const approved = (Array.isArray(entries) ? entries : []).filter((e) => {
    const s = String(e?.status ?? '').toLowerCase();
    return s === 'approved' || s === 'active';
  });

  const isScopedEntry = (e) => (e?.goalId ?? e?.goal_id) != null || (e?.loopId ?? e?.loop_id) != null;
  const selected = effectiveScope === 'all' ? approved : approved.filter((e) => !isScopedEntry(e));

  let globalCount = 0;
  let scopedCount = 0;
  const exportedEntries = selected.map((e) => {
    const scoped = isScopedEntry(e);
    if (scoped) scopedCount += 1;
    else globalCount += 1;

    const entry = {
      kind: e.kind,
      project: e.project ?? null,
      repo: e.repo ?? null,
      stepKey: e.stepKey ?? null,
      title: e.title,
      body: e.body ?? '',
      applies: e.applies ?? '',
      doesNotApply: e.doesNotApply ?? '',
      triggers: typeof e.triggers === 'object' && e.triggers ? e.triggers : {},
      checkId: e.checkId ?? null,
      evidenceCount: Number(e.evidenceCount ?? 1),
      sourceKind: e.sourceKind ?? 'manual',
    };

    if (scoped) {
      entry.scoped = {
        goalTitle:
          typeof (e.goalTitle ?? e.goal_title) === 'string' && (e.goalTitle ?? e.goal_title).trim()
            ? (e.goalTitle ?? e.goal_title).trim()
            : null,
        loopTitle:
          typeof (e.loopTitle ?? e.loop_title) === 'string' && (e.loopTitle ?? e.loop_title).trim()
            ? (e.loopTitle ?? e.loop_title).trim()
            : null,
      };
    }

    return entry;
  });

  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: now,
    counts: {
      global: globalCount,
      scoped: scopedCount,
    },
    entries: exportedEntries,
  };
}

/**
 * Validates and normalizes an imported portable brain file (supports v1 and v2).
 */
export function parsePortableImport(raw) {
  const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== 'object') {
    throw new Error('Invalid brain export payload: expected JSON object');
  }
  if (obj.schemaVersion !== 1 && obj.schemaVersion !== EXPORT_SCHEMA_VERSION) {
    throw new Error(`Unsupported brain export schemaVersion: ${obj.schemaVersion}`);
  }
  if (!Array.isArray(obj.entries)) {
    throw new Error('Invalid brain export payload: entries must be an array');
  }
  return obj.entries
    .filter((e) => e && typeof e === 'object' && typeof e.title === 'string' && e.title.trim())
    .map((e) => {
      const hasScopedObj = e.scoped && typeof e.scoped === 'object' && !Array.isArray(e.scoped);
      const flatGoalTitle = typeof e.goalTitle === 'string' && e.goalTitle.trim() ? e.goalTitle.trim() : null;
      const flatLoopTitle = typeof e.loopTitle === 'string' && e.loopTitle.trim() ? e.loopTitle.trim() : null;
      const isFlatScoped =
        String(e.scope ?? '').trim().toLowerCase() === 'scoped' ||
        e.goalId != null ||
        e.loopId != null ||
        flatGoalTitle !== null ||
        flatLoopTitle !== null;

      return {
        kind: typeof e.kind === 'string' ? e.kind.trim().toLowerCase() : 'rule',
        project: typeof e.project === 'string' && e.project.trim() ? e.project.trim() : null,
        repo: typeof e.repo === 'string' && e.repo.trim() ? e.repo.trim() : null,
        stepKey: typeof e.stepKey === 'string' && e.stepKey.trim() ? e.stepKey.trim() : null,
        title: e.title.trim(),
        body: typeof e.body === 'string' ? e.body.trim() : '',
        applies: typeof e.applies === 'string' ? e.applies.trim() : '',
        doesNotApply: typeof e.doesNotApply === 'string' ? e.doesNotApply.trim() : '',
        triggers: e.triggers && typeof e.triggers === 'object' && !Array.isArray(e.triggers) ? e.triggers : {},
        checkId: typeof e.checkId === 'string' && e.checkId.trim() ? e.checkId.trim() : null,
        evidenceCount: Math.max(1, Number.isFinite(Number(e.evidenceCount)) ? Math.trunc(Number(e.evidenceCount)) : 1),
        sourceKind: 'import',
        scoped: hasScopedObj
          ? {
              goalTitle: typeof e.scoped.goalTitle === 'string' && e.scoped.goalTitle.trim() ? e.scoped.goalTitle.trim() : null,
              loopTitle: typeof e.scoped.loopTitle === 'string' && e.scoped.loopTitle.trim() ? e.scoped.loopTitle.trim() : null,
            }
          : isFlatScoped
            ? { goalTitle: flatGoalTitle, loopTitle: flatLoopTitle }
            : null,
      };
    });
}
