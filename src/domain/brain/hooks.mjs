/**
 * Unified hook adapter for Claude Code and Antigravity CLI (`agy`),
 * plus portable approved-only export/import and in-session distillation prompt builder.
 *
 * Critical differences handled here:
 *  - Claude Code: UserPromptSubmit -> `hookSpecificOutput.additionalContext`;
 *                 PreToolUse -> `hookSpecificOutput.permissionDecision` ('allow'|'deny').
 *  - Antigravity (`agy`): PreInvocation -> `systemMessage` (omitted when empty to prevent history bloat);
 *                         PreToolUse -> explicit `{ decision: 'allow' | 'deny', reason }`
 *                         (because `{}` denies in `agy` CLI).
 */

export const EXPORT_SCHEMA_VERSION = 1;

/**
 * Normalizes raw stdin JSON from Claude Code or Antigravity CLI hooks.
 * @param {'claude' | 'agy'} engine
 * @param {object} raw
 */
export function normalizeHookInput(engine, raw = {}) {
  const eng = String(engine ?? 'claude').trim().toLowerCase() === 'agy' ? 'agy' : 'claude';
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
    engine: 'claude',
    event,
    sessionId: payload.session_id ?? null,
    prompt: String(payload.prompt ?? ''),
    toolName: String(payload.tool_name ?? ''),
    toolInput: payload.tool_input ?? {},
    cwd: payload.cwd ?? null,
  };
}

/**
 * Formats a brain hook decision into the exact JSON schema expected by Claude Code or `agy`.
 */
export function formatHookOutput(engine, event, { block = '', blocked = false, reason = null } = {}) {
  const eng = String(engine ?? 'claude').trim().toLowerCase() === 'agy' ? 'agy' : 'claude';

  if (event === 'gate') {
    if (eng === 'agy') {
      // Always emit explicit `decision` because `{}` denies in agy CLI.
      return blocked
        ? { decision: 'deny', reason: reason || 'Blocked by Relie brain gate' }
        : { decision: 'allow' };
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
export function buildDistillPrompt(cases = []) {
  if (!Array.isArray(cases) || cases.length === 0) {
    return '';
  }
  const lines = [
    'Distill the following user correction cases into compact, reusable Relie brain entries.',
    'Rules:',
    '- Group repeated mistakes into 1 concise rule, gotcha, or deterministic check.',
    '- Keep each title <= 100 chars and body <= 240 chars.',
    '- Include a one-line `applies` example and optional `doesNotApply` counter-example.',
    '- Never include client code, secrets, or session-specific file paths.',
    '- Output a JSON array of objects: `[{"kind":"rule|gotcha|check","scope":"global|project|loop","title":"...","body":"...","applies":"...","doesNotApply":"...","triggers":{}}]`',
    '',
    'Correction cases:',
  ];
  for (const c of cases) {
    lines.push(
      `- Case #${c.id} [${c.category || 'steering'}, score=${c.signalScore ?? c.signal_score ?? 0}]: ` +
        `Correction: "${String(c.correctionText ?? c.correction_text ?? '').slice(0, 260)}"` +
        (c.replyNExcerpt ?? c.reply_n_excerpt
          ? ` | Prior reply tail: "${String(c.replyNExcerpt ?? c.reply_n_excerpt).slice(0, 220)}"`
          : ''),
    );
  }
  return lines.join('\n');
}

/**
 * Builds a portable, versioned export payload containing ONLY approved distilled entries
 * (never raw turns, never `brain_cases`, never session/goal IDs).
 */
export function buildPortableExport(entries = [], now = new Date().toISOString()) {
  const approved = (Array.isArray(entries) ? entries : []).filter((e) => {
    const s = String(e?.status ?? '').toLowerCase();
    return s === 'approved' || s === 'active';
  });

  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: now,
    entries: approved.map((e) => ({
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
    })),
  };
}

/**
 * Validates and normalizes an imported portable brain file.
 */
export function parsePortableImport(raw) {
  const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== 'object') {
    throw new Error('Invalid brain export payload: expected JSON object');
  }
  if (obj.schemaVersion !== EXPORT_SCHEMA_VERSION) {
    throw new Error(`Unsupported brain export schemaVersion: ${obj.schemaVersion}`);
  }
  if (!Array.isArray(obj.entries)) {
    throw new Error('Invalid brain export payload: entries must be an array');
  }
  return obj.entries
    .filter((e) => e && typeof e === 'object' && typeof e.title === 'string' && e.title.trim())
    .map((e) => ({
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
    }));
}
