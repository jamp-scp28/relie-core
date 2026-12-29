import { withSessionRouting } from '../app/session-routing.mjs';
import { inheritedPermissionMode } from '../domain/delegation-permissions.mjs';
import { startAutoWorker } from './autoworker.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { buildBrief } from '../app/brief.mjs';
import {
  prepareBrainDelivery,
  captureCorrectionIfNeeded,
  checkBrainGatesForTool,
  instrumentTurnContext,
} from '../app/brain.mjs';
import { approvePendingJobs } from '../app/goal-jobs.mjs';
import { cycleStatus } from '../app/loop-cycles.mjs';
import {
  getLoopLedger,
  reconcileLoopLedger,
  recordStepFinished,
  seedLoopLedger,
} from '../app/loop-ledger.mjs';
import { isTimestampAtOrBefore, readGoalPause, resolveCurrentStepKey } from '../app/loop-pause.mjs';
import { createReviewActions, detailFromTurn } from '../app/review-actions.mjs';
import { planningHistory } from '../domain/batch-plan.mjs';
import { buildTurnNote, isBatchPlanPrompt } from '../app/turn-note.mjs';
import { resolveGrants } from '../domain/grants.mjs';
import { isDisallowedByEffects } from '../domain/command-policy.mjs';
import { normalizeStopKeys } from '../domain/coordinator.mjs';
import { classifySuggestionResponse } from '../domain/brain/suggestions.mjs';
import { isClosed, isOpen } from '../domain/goals.mjs';
import { formatQuestionAnswers } from '../domain/loop-questions.mjs';
import { parseReview } from '../domain/review.mjs';
import { clearActivity, clearActivityBackgroundAgents, readActivity, writeActivity } from './activity.mjs';
import { touchWorkerWake } from './worker-wake.mjs';
import { buildModelsMap, normalizeEngineId } from '../domain/engines.mjs';
import { refreshAgyModelsCache } from './agy-models.mjs';
import { createApi, modelSettingKey, RelieApiError } from './api.mjs';
import { readCodexModelsCache } from './codex-config.mjs';
import {
  DEFAULT_PERMISSION_MODE,
  getConfigurableSettings,
  isBypassPermissionMode,
  normalizeCodexReasoningEffort,
  normalizeDefaultAgent,
  normalizePermissionMode,
  readWorkspacePermissionMode,
  readReviewCardMode,
  resolveUnattendedClaudePermissionMode,
  writeWorkspaceSettings,
} from './settings.mjs';
import {
  clearSessionApprovals,
  listPendingApprovals,
  readApprovalAnswer,
  writeApprovalAnswer,
  writePendingApproval,
} from './approvals-store.mjs';
import { createBatchRunner } from './batch-runner.mjs';
import { getBatch as getBatchDb, listBatches as listBatchesDb } from './db/batches.mjs';
import { listGoalFacts } from './db/goal-facts.mjs';
import { completeTask, listTasks, takeParked, takeProposal } from './db/board.mjs';
import {
  addGoal,
  addNote as addGoalNote,
  autoStatus,
  closeGoal,
  getGoal,
  recentUserNotes,
  reopenGoal as reopenGoalDb,
  setGoalStatus,
  updateGoal as updateGoalDb,
} from './db/goals.mjs';
import {
  deleteProject as deleteProjectDb,
  listProjectMeta,
  projectItemsOf,
  renameProject as renameProjectDb,
  setProjectMeta,
  tagProjectItem as tagProjectItemDb,
  untagProjectItem as untagProjectItemDb,
} from './db/projects.mjs';
import {
  addNote as addNoteDb,
  deleteNote as deleteNoteDb,
  listNotes as listNotesDb,
  updateNote as updateNoteDb,
} from './db/notes.mjs';
import {
  deleteMemory as deleteMemoryDb,
  ensureMemoriesSchema,
  listMemories as listMemoriesDb,
  upsertMemory,
} from './db/memories.mjs';
import {
  attachGoalLoop,
  ensureLoopsSchema,
  getGoalLoop,
  updateGoalLoopState,
  getLoopTemplate,
} from './db/loops.mjs';
import { migratePostmortemsToPlaybook } from './db/playbook.mjs';
import {
  createPostmortem as createPostmortemDb,
  ensurePostmortemsSchema,
} from './db/postmortems.mjs';
import {
  addTask as addTaskDb,
  deleteTask as deleteTaskDb,
  updateTask as updateTaskDb,
} from './db/tasks.mjs';
import { getSessionOrigins, recordSessionOrigin } from './db/provenance.mjs';
import { listSuggestionOutcomes, recordSuggestionOutcome } from './db/suggestions.mjs';
import {
  createSession as createSessionDb,
  getSession,
  getTurns,
  listGoalSessions,
  setSessionGoal as setSessionGoalDb,
  setStatus,
} from './db/sessions.mjs';
import { createRunner } from './runner.mjs';
import {
  chooseRoute as chooseAdaptiveRoute,
  explainDecision as explainAdaptiveDecision,
  getAdaptivePolicy,
  getAdaptiveStats,
  setAdaptivePolicy,
} from '../app/adaptive-brain.mjs';
import { ensureReviews, reviewFor, reviewTarget } from './delegate-review.mjs';
import { writerFor } from './delegate-writers.mjs';
import { awaitChild, requestTurn, awaitingDelegates } from '../app/delegate-results.mjs';
import { createAgentSupervisor } from '../app/agent-supervisor.mjs';
import {
  checkpointTask as checkpointTaskApp,
  getTaskRecoveryState,
  processDueResets as processDueResetsApp,
} from '../app/recovery.mjs';
import {
  clearPersistedCooldowns,
  listPersistedCooldowns,
  listUsageWindows,
  setPersistedCooldown,
} from './db/usage.mjs';
import { readQuotaSnapshot } from './quota-router.mjs';
import { collectLocalUsage } from './usage-monitor.mjs';

const GOAL_LINE_RE = /^\s*goal:\s*/i;
const APPROVAL_POLL_MS = 250;
const DEFAULT_APPROVAL_TIMEOUT_MS = 600000;
const SHELL_TOOLS = new Set(['bash', 'run_command', 'shell', 'execute']);

function extractShellCommand(toolName, input) {
  const key = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!SHELL_TOOLS.has(key) || !input || typeof input !== 'object') return null;
  if (typeof input.command === 'string') return input.command;
  if (typeof input.cmd === 'string') return input.cmd;
  if (typeof input.CommandLine === 'string') return input.CommandLine;
  return null;
}

function assertUnattendedEngine(engine, { allowAgy = false, allowCodex = false } = {}) {
  const resolved = normalizeEngineId(engine) || 'claude';
  const ok =
    resolved === 'claude' ||
    (allowAgy && resolved === 'agy') ||
    (allowCodex && resolved === 'codex');
  if (!ok) {
    throw new RelieApiError(
      `Engine "${resolved}" is not allowed in unattended mode (only "claude" is supported)`,
      400,
    );
  }
}

function resolveApprovalTimeoutMs(env) {
  const raw = env?.RELIE_APPROVAL_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_APPROVAL_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_APPROVAL_TIMEOUT_MS;
}

function summarizeApprovalRequest(toolName, input) {
  if (input && typeof input === 'object') {
    if (typeof input.command === 'string' && input.command.trim()) return input.command.trim();
    if (typeof input.file_path === 'string' && input.file_path.trim()) return input.file_path.trim();
    if (typeof input.path === 'string' && input.path.trim()) return input.path.trim();
    if (typeof input.description === 'string' && input.description.trim()) return input.description.trim();
  }
  return typeof toolName === 'string' ? toolName : '';
}

function formatWaitingForApproval(summary) {
  const clean = String(summary ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Waiting for approval…';
  const clipped = clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
  return `Waiting for approval: ${clipped}`;
}

function buildPermissionDecision(answer, input, request) {
  if (!answer || !answer.allow) {
    return {
      behavior: 'deny',
      message: typeof answer?.message === 'string' && answer.message ? answer.message : 'Permission denied',
    };
  }
  const baseInput = input && typeof input === 'object' ? input : {};
  const updatedInput = answer.answers != null ? { ...baseInput, answers: answer.answers } : baseInput;
  const decision = {
    behavior: 'allow',
    updatedInput,
  };
  if (answer.always && request?.permission_suggestions !== undefined && request?.permission_suggestions !== null) {
    decision.updatedPermissions = request.permission_suggestions;
  }
  return decision;
}

export function loadWorkspaceModels(
  workspace,
  { readCodexModels = readCodexModelsCache, agyModels = null } = {},
) {
  let overrides = null;
  if (workspace) {
    const file = join(workspace, 'models.json');
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          overrides = parsed;
        }
      } catch {
        // Fall back to built-in defaults if models.json is unreadable or malformed.
      }
    }
  }
  const hasExplicitCodex = Boolean(overrides && Object.prototype.hasOwnProperty.call(overrides, 'codex'));
  if (!hasExplicitCodex && typeof readCodexModels === 'function') {
    const cached = readCodexModels();
    if (Array.isArray(cached) && cached.length > 0) {
      overrides = { ...(overrides || {}), codex: cached };
    }
  }
  const hasManualAgy = Boolean(
    overrides &&
      Object.prototype.hasOwnProperty.call(overrides, 'agy') &&
      typeof overrides.agyRefreshedAt !== 'number',
  );
  if (!hasManualAgy && Array.isArray(agyModels) && agyModels.length > 0) {
    overrides = { ...(overrides || {}), agy: agyModels };
  }
  return buildModelsMap(overrides);
}

function parseGoalPrompt(prompt) {
  if (!GOAL_LINE_RE.test(prompt)) return null;
  const firstLine = prompt.replace(GOAL_LINE_RE, '').split(/\r?\n/)[0] ?? '';
  return firstLine.trim() || null;
}

function deriveTitle(prompt, fallback = 'New session') {
  const firstLine = String(prompt ?? '').trim().split(/\r?\n/)[0] ?? '';
  const withoutImages = firstLine.replace(/\[image:[^\]]*\]/gi, ' ').replace(GOAL_LINE_RE, '').replace(/\s+/g, ' ').trim();
  const cleaned = withoutImages || (/\[image:[^\]]*\]/i.test(firstLine) ? '[image]' : '');
  if (!cleaned) return fallback;
  return cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
}

function readSkillMeta(skillMdPath, fallbackName) {
  try {
    const raw = readFileSync(skillMdPath, 'utf8');
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) return { name: fallbackName, description: '' };
    const nameMatch = fm[1].match(/^name:\s*(.+)$/m);
    const descMatch = fm[1].match(/^description:\s*(.+)$/m);
    const unquote = (v) => String(v ?? '').trim().replace(/^['"]|['"]$/g, '');
    return {
      name: nameMatch ? unquote(nameMatch[1]) || fallbackName : fallbackName,
      description: descMatch ? unquote(descMatch[1]) : '',
    };
  } catch {
    return { name: fallbackName, description: '' };
  }
}

function scanSkillsDir(dir, seen, out) {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    const meta = readSkillMeta(skillMd, entry.name);
    const key = meta.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(meta);
  }
}

function listWorkspacePlugins(workspace) {
  if (!workspace) return [];
  const pluginsDir = join(workspace, 'plugins');
  if (!existsSync(pluginsDir)) return [];
  try {
    return readdirSync(pluginsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, mention: `@${d.name}`, enabled: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function listWorkspaceSkills(workspace) {
  if (!workspace) return [];
  const seen = new Set();
  const out = [];
  scanSkillsDir(join(workspace, '.claude', 'skills'), seen, out);
  scanSkillsDir(join(workspace, 'skills'), seen, out);
  scanSkillsDir(join(workspace, 'learned-skills'), seen, out);
  const pluginsDir = join(workspace, 'plugins');
  if (existsSync(pluginsDir)) {
    try {
      for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          scanSkillsDir(join(pluginsDir, entry.name, 'skills'), seen, out);
        }
      }
    } catch {
      // Ignore unreadable plugin directories.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function requireSession(db, id) {
  if (!id) throw new RelieApiError('Session id is required', 400);
  const session = getSession(db, id);
  if (!session) throw new RelieApiError(`Session not found: ${id}`, 404);
  return session;
}

function lookupCoordinatorGoalId(db, sessionId) {
  if (!sessionId) return null;
  try {
    const row = db
      .prepare('SELECT goal_id AS goalId FROM goal_loops WHERE coordinator_session_id = ?1 LIMIT 1')
      .get(sessionId);
    return row?.goalId != null ? Number(row.goalId) : null;
  } catch {
    return null;
  }
}

function requireGoal(db, id) {
  const gid = Number(id);
  if (!Number.isInteger(gid) || gid <= 0) {
    throw new RelieApiError(`Invalid goal id: ${id}`, 400);
  }
  const goal = getGoal(db, gid);
  if (!goal) throw new RelieApiError(`Goal #${id} not found`, 404);
  return goal;
}

function takeProposalOrThrow(db, id) {
  const pid = Number(id);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RelieApiError(`Invalid proposal id: ${id}`, 400);
  }
  const taken = takeProposal(db, pid);
  if (!taken) {
    throw new RelieApiError(`Proposal #${id} not found`, 404);
  }
  return taken;
}

/**
 * Returns the desktop app's HTTP API when Relie is actually listening, otherwise
 * the standalone (direct-DB) API. A leftover `secrets/api.json` from a closed
 * Relie no longer forces the HTTP client (which then failed with "not reachable on port …").
 */
export async function connectApi({ db, workspace = null, env = process.env } = {}) {
  const httpApi = createApi({ workspace });
  const standalone = () => createStandaloneApi({ db, workspace, env });
  if (await httpApi.reachable()) return withStandaloneFallback(httpApi, standalone);
  return standalone();
}

/**
 * Wraps the desktop client so relie-core keeps working when Relie Desktop goes away mid-session:
 * the first call that cannot reach it (request never delivered) is redone on the standalone engine,
 * and every later call goes there too. Errors Desktop actually returned are passed through as-is.
 */
export function withStandaloneFallback(httpApi, makeStandalone) {
  let fallback = null;
  const toStandalone = () => (fallback ??= makeStandalone());
  return new Proxy(httpApi, {
    get(target, prop, receiver) {
      if (fallback) return Reflect.get(fallback, prop);
      if (prop === 'available') return () => true;
      if (prop === 'reachable') return async () => true;
      if (prop === 'isStandalone') return false;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return async (...args) => {
        if (fallback) return fallback[prop](...args);
        try {
          return await value.apply(target, args);
        } catch (err) {
          if (!err?.unreachable) throw err;
          const local = toStandalone();
          if (typeof local[prop] !== 'function') throw err;
          return local[prop](...args);
        }
      };
    },
  });
}

const ALLOWED_ATTACHMENT_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'txt', 'md']);

/**
 * Saves an image or offloaded text attachment to `<workspace>/downloads/attachments/<name>`,
 * matching Relie server's `save_attachment` rules, and returns `{ path }`.
 */
export function saveWorkspaceAttachment(workspace, name, bytes) {
  if (!workspace) {
    throw new RelieApiError('Workspace path is required to save attachments', 400);
  }
  const rawName = basename(String(name ?? '').replace(/\\/g, '/')).replace(/[^\w.\-]/g, '_');
  const ext = extname(rawName).slice(1).toLowerCase();
  if (!ALLOWED_ATTACHMENT_EXTS.has(ext)) {
    throw new RelieApiError('Only images (png, jpg, gif, webp) or text (txt, md) can be attached', 400);
  }
  const stem = rawName.slice(0, rawName.length - ext.length - 1) || 'attachment';
  const dir = join(workspace, 'downloads', 'attachments');
  mkdirSync(dir, { recursive: true });
  let candidate = `${stem}.${ext}`;
  let idx = 1;
  while (existsSync(join(dir, candidate))) {
    candidate = `${stem}-${idx}.${ext}`;
    idx += 1;
  }
  const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  writeFileSync(join(dir, candidate), data);
  return { path: `downloads/attachments/${candidate}` };
}

/**
 * Creates a standalone, zero-HTTP implementation of the `createApi` interface
 * backed directly by `relie.db` and a headless `runner`.
 */
export function createStandaloneApi({
  db,
  workspace = null,
  runner = null,
  env = process.env,
  createRunnerImpl = createRunner,
  createBatchRunnerImpl = createBatchRunner,
  buildTurnNoteImpl = buildTurnNote,
  startAutoWorkerImpl = startAutoWorker,
  refreshAgyModels = refreshAgyModelsCache,
  readCodexModels = readCodexModelsCache,
  unattended = null,
} = {}) {
  if (!db) throw new RelieApiError('Database is required');

  const isUnattended = Boolean(unattended);
  const allowCommand = typeof unattended?.allowCommand === 'function' ? unattended.allowCommand : null;
  const allowAgy = unattended?.allowAgy === true;
  const allowCodex = unattended?.allowCodex === true;
  const unattendedEngines = { allowAgy, allowCodex };
  const unattendedBypassEngines = [
    ...(allowAgy ? ['agy'] : []),
    ...(allowCodex ? ['codex'] : []),
  ];
  const pendingWaiters = new Map();
  const sessionEffects = new Map();
  const approvalTimeoutMs = resolveApprovalTimeoutMs(env);

  const registerWaiter = (sessionId, cancelFn) => {
    let set = pendingWaiters.get(sessionId);
    if (!set) {
      set = new Set();
      pendingWaiters.set(sessionId, set);
    }
    set.add(cancelFn);
    return () => {
      set.delete(cancelFn);
      if (set.size === 0) pendingWaiters.delete(sessionId);
    };
  };

  const denyAndClearSessionApprovals = (sessionId, message = 'Session stopped') => {
    const set = pendingWaiters.get(sessionId);
    if (set) {
      for (const cancelFn of [...set]) {
        cancelFn({ behavior: 'deny', message });
      }
    }
    clearSessionApprovals(workspace, sessionId);
  };

  const onPermissionRequest = async ({ sessionId, requestId, toolName, input, request } = {}) => {
    if (!workspace) {
      return { behavior: 'deny', message: 'Workspace is required for approvals' };
    }
    const sid = sessionId != null ? String(sessionId) : '';
    if (!sid) {
      return { behavior: 'deny', message: 'Session id is required for approvals' };
    }
    const id = requestId != null && requestId !== '' ? String(requestId) : randomUUID();
    const resolvedTool = toolName ?? request?.tool_name ?? null;
    const resolvedInput = input ?? request?.input ?? {};
    const command = extractShellCommand(resolvedTool, resolvedInput);

    const effectDenyReason = isDisallowedByEffects({
      toolName: resolvedTool,
      input: resolvedInput,
      command,
      effects: sessionEffects.get(sid) ?? null,
      workspace,
    });
    if (effectDenyReason) {
      return { behavior: 'deny', message: effectDenyReason };
    }

    try {
      const sess = getSession(db, sid);
      const gateGoalId = sess?.goalId ?? lookupCoordinatorGoalId(db, sid);
      const gateGoal = gateGoalId != null ? getGoal(db, gateGoalId) : null;
      let gateLoop = null;
      let gateLedger = null;
      let gateFacts = null;
      if (gateGoal) {
        try {
          ensureLoopsSchema(db);
          gateLoop = getGoalLoop(db, gateGoal.id);
          if (gateLoop) gateLedger = getLoopLedger(db, gateGoal.id);
        } catch {
          // ignore
        }
        try {
          gateFacts = listGoalFacts(db, gateGoal.id);
        } catch {
          // ignore
        }
      }
      const gateResult = checkBrainGatesForTool(db, {
        sessionId: sid,
        toolName: resolvedTool,
        input: resolvedInput,
        command,
        goal: gateGoal,
        loop: gateLoop,
        ledger: gateLedger,
        goalFacts: gateFacts,
      });
      if (gateResult.blocked) {
        return { behavior: 'deny', message: gateResult.reason };
      }
    } catch {
      // Fail open on brain gate errors.
    }

    if (isUnattended && allowCommand && command !== null) {
      let allowed = false;
      try {
        allowed = Boolean(await allowCommand(command));
      } catch {
        allowed = false;
      }
      if (allowed) {
        return {
          behavior: 'allow',
          updatedInput: resolvedInput && typeof resolvedInput === 'object' ? resolvedInput : {},
        };
      }
    }

    const summary = summarizeApprovalRequest(resolvedTool, resolvedInput);
    writePendingApproval(workspace, {
      id,
      sessionId: sid,
      tool: resolvedTool,
      input: resolvedInput,
      summary,
      ...(Array.isArray(resolvedInput?.questions) ? { questions: resolvedInput.questions } : {}),
      ...(request?.permission_suggestions !== undefined ? { suggestions: request.permission_suggestions } : {}),
    });

    const prevActivity = readActivity(workspace, sid);
    const waitingLabel = formatWaitingForApproval(summary);
    writeActivity(workspace, sid, {
      activeStep: waitingLabel,
      bullets: Array.isArray(prevActivity?.bullets) ? prevActivity.bullets : [],
      filesChanged: Array.isArray(prevActivity?.filesChanged) ? prevActivity.filesChanged : [],
      ...(prevActivity?.partialText ? { partialText: prevActivity.partialText } : {}),
      waiting: waitingLabel,
      updatedAt: new Date().toISOString(),
    });

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let unregister = null;

      const finish = (decision) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        unregister?.();
        const current = readActivity(workspace, sid);
        if (current?.waiting === waitingLabel) {
          if (prevActivity) {
            writeActivity(workspace, sid, {
              ...prevActivity,
              updatedAt: new Date().toISOString(),
            });
          } else {
            clearActivity(workspace, sid);
          }
        }
        resolve(decision);
      };

      unregister = registerWaiter(sid, finish);
      const deadline = Date.now() + approvalTimeoutMs;

      const check = () => {
        if (settled) return;
        const answer = readApprovalAnswer(workspace, id);
        if (answer) {
          finish(buildPermissionDecision(answer, resolvedInput, request));
          return;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const message = 'Approval timed out';
          writeApprovalAnswer(workspace, id, { allow: false, message });
          finish({ behavior: 'deny', message });
          return;
        }
        timer = setTimeout(check, Math.min(APPROVAL_POLL_MS, remaining));
      };

      timer = setTimeout(check, Math.min(APPROVAL_POLL_MS, approvalTimeoutMs));
    });
  };

  const activeRunner =
    runner ??
    createRunnerImpl({
      db,
      workspace,
      env,
      onPermissionRequest,
      ...(isUnattended
        ? {
            allowBypass:
              unattendedBypassEngines.length === 0
                ? false
                : unattendedBypassEngines.length === 1
                  ? unattendedBypassEngines[0]
                  : unattendedBypassEngines,
          }
        : {}),
    });

  // The mode a delegated child of `parentId` must have: inherited, never wider (see delegation-permissions).
  const parentInheritedMode = (parentId) => {
    const parent = getSession(db, parentId);
    return inheritedPermissionMode(parent, { parentDefault: parent ? readWorkspacePermissionMode(workspace, parent.engine) : null });
  };
  // Writer and reviewer turns run in the child's stored (inherited) mode, resolved like any session.
  const childTurnMode = (id) => {
    const child = getSession(db, id);
    return child?.permissionMode || readWorkspacePermissionMode(workspace, child?.engine) || DEFAULT_PERMISSION_MODE;
  };

  const dispatchTurn = (id, prompt, opts = {}) => {
    // Opted-in agy/codex turns keep their workspace permission mode; claude uses workerPermissionMode (or inherits permissionMode, clamping bypass).
    const sessionEngine = normalizeEngineId(getSession(db, id)?.engine);
    const freeAgy = allowAgy && sessionEngine === 'agy';
    const freeCodex = allowCodex && sessionEngine === 'codex';
    const unattendedMode = freeAgy
      ? readWorkspacePermissionMode(workspace, 'agy') || DEFAULT_PERMISSION_MODE
      : freeCodex
        ? readWorkspacePermissionMode(workspace, 'codex') || DEFAULT_PERMISSION_MODE
        : effectiveWorkerMode();
    const turnOpts = isUnattended
      ? {
          ...opts,
          permissionMode:
            opts.permissionMode && !isBypassPermissionMode(opts.permissionMode)
              ? opts.permissionMode
              : unattendedMode,
          onPermissionRequest,
        }
      : { onPermissionRequest, ...opts };
    // Only the user's own message opens their browser: not the context note, nor unattended turns.
    // The exception is an approved job, for which the worker passes `chrome` explicitly.
    if (!isUnattended && /claude-in-chrome/i.test(prompt)) turnOpts.chrome = true;
    const review = reviewFor(db,id);
    if (review) {
      Object.assign(turnOpts,{ cwd:review.integration, dirs:[], permissionMode:childTurnMode(id) });
      delete turnOpts.refreshQueuedTurn;
    }
    const writer = writerFor(db,id);
    if (writer) {
      if (!existsSync(writer.checkout)) throw new RelieApiError('Writer checkout unavailable',409);
      Object.assign(turnOpts,{ cwd:writer.checkout, dirs:[], permissionMode:childTurnMode(id) });
      delete turnOpts.refreshQueuedTurn;
    }
    if (writer) turnOpts.routingRole = 'execute';
    if (review) turnOpts.routingRole = 'review';
    turnOpts.routeAtLaunch = (session, options) =>
      withSessionRouting(db, { sessionId: id, session, prompt, opts: options });
    const p = activeRunner.send(id, prompt, turnOpts);
    if (p && typeof p.catch === 'function') {
      p.catch(() => {});
    }
    return p;
  };

  const batchRunner = createBatchRunnerImpl({ db, runner: activeRunner, dispatchTurn, workspace });
  try {
    batchRunner.recoverBatches();
  } catch {
    // Ignore recovery errors on read-only or partial DBs.
  }
  try {
    migratePostmortemsToPlaybook(db);
  } catch {
    // Ignore migration errors on read-only or partial DBs.
  }

  /**
   * Resuming a goal means "carry on", but autopilot keeps pausing while the goal's newest batch is
   * completed or blocked. So resume moves that batch on: a completed batch lands now (merge or PR, per
   * its finish mode); a blocked one switches to auto, which runs a resolver and then lands it.
   * Returns what happened (`message` always set), or null when no batch is waiting.
   */
  async function landWaitingBatch(goalId) {
    let row;
    try {
      row = db.prepare('SELECT id, status FROM batches WHERE goal_id = ?1 ORDER BY id DESC LIMIT 1').get(goalId);
    } catch {
      return null;
    }
    if (!row || (row.status !== 'completed' && row.status !== 'blocked')) return null;
    const id = row.id;
    try {
      if (row.status === 'completed') {
        const res = await batchRunner.landBatch(id);
        const landed = res?.batch ?? getBatchDb(db, id);
        const message = landed?.status === 'pr_open'
          ? `batch #${id} pushed; PR opened${landed.prUrl ? `: ${landed.prUrl}` : ''}`
          : `batch #${id} merged into ${landed?.baseBranch || 'base'}`;
        return { id, status: landed?.status ?? null, prUrl: landed?.prUrl || null, message };
      }
      if (typeof activeRunner?.send !== 'function') {
        return { id, status: 'blocked', error: true, message: `batch #${id} is blocked: run \`relie batch resolve ${id}\` (or \`relie batch auto ${id} on\`) to unblock the loop` };
      }
      await batchRunner.setAutonomy(id, 'auto');
      return { id, status: 'blocked', message: `batch #${id} was blocked: switched it to auto, so a resolver fixes it and then it lands` };
    } catch (err) {
      return {
        id,
        status: row.status,
        error: true,
        message: `batch #${id} could not land, so the loop stays paused: ${String(err?.message ?? err).slice(0, 300)}`,
      };
    }
  }

  const readLinks = () => {
    try {
      return db
        .prepare('SELECT name, path FROM links ORDER BY name COLLATE NOCASE')
        .all()
        .map((r) => ({ name: r.name, path: r.path }));
    } catch {
      return [];
    }
  };

  const safeProjectItems = (proj) => {
    if (!proj) return [];
    try {
      return projectItemsOf(db, proj);
    } catch {
      return [];
    }
  };

  const initialSettings = getConfigurableSettings(workspace);
  const settings = {
    defaultAgent: initialSettings.defaultAgent,
    claudeModel: initialSettings.claudeModel,
    agyModel: initialSettings.agyModel,
    codexModel: initialSettings.codexModel,
    codexReasoningEffort: initialSettings.codexReasoningEffort,
    permissionMode: initialSettings.permissionMode,
    agyPermissionMode: initialSettings.agyPermissionMode,
    codexPermissionMode: initialSettings.codexPermissionMode,
    workerPermissionMode: initialSettings.workerPermissionMode,
  };

  const effectiveWorkerMode = () => {
    if (workspace) return resolveUnattendedClaudePermissionMode(workspace);
    const candidate = settings.workerPermissionMode || settings.permissionMode || DEFAULT_PERMISSION_MODE;
    return isBypassPermissionMode(candidate) ? DEFAULT_PERMISSION_MODE : candidate;
  };

  function validateEffort(engine, effort) {
    if (effort == null || effort === '') return null;
    if (engine === 'claude' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) return effort;
    if (engine === 'codex' && typeof effort === 'string') {
      try {
        return normalizeCodexReasoningEffort(effort) || null;
      } catch (err) {
        throw new RelieApiError(err.message, 400);
      }
    }
    throw new RelieApiError('Invalid effort for ' + engine, 400);
  }

  const resolveModelFor = (engine, explicitModel = null) => {
    if (typeof explicitModel === 'string') return explicitModel || null;
    const key = modelSettingKey(engine);
    if (!key) return null;
    const saved = settings[key];
    return typeof saved === 'string' && saved.length > 0 ? saved : null;
  };

  const prepareTurn = (
    id,
    { prompt, project = null, initialDirs = [], goalId = null, brainGoalId = null, includeGoalContext = true },
  ) => {
    const links = readLinks();
    const projectItems = safeProjectItems(project);
    const { dirs, linked } = resolveGrants({
      prompt,
      project,
      links,
      projectItems,
      dirs: initialDirs,
      refProjectItems: (ref) => safeProjectItems(ref),
    });

    if (dirs.length > 0) {
      db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(JSON.stringify(dirs), id);
    }

    const goal = goalId != null ? getGoal(db, goalId) : null;
    const resolvedBrainGoalId = goalId ?? brainGoalId ?? lookupCoordinatorGoalId(db, id);
    const brainGoal =
      resolvedBrainGoalId != null
        ? goal && Number(goal.id) === Number(resolvedBrainGoalId)
          ? goal
          : getGoal(db, resolvedBrainGoalId)
        : null;
    let priorSessions = [];
    if (goal && includeGoalContext) {
      try {
        priorSessions = listGoalSessions(db, goal.id, { includeClosed: true })
          .filter((s) => s.id !== id)
          .slice(0, 3);
      } catch {
        priorSessions = [];
      }
    }

    let brief = '';
    if (goalId != null) {
      try {
        brief = buildBrief(db, { project, goal: goalId });
      } catch {
        brief = '';
      }
    } else if (project) {
      try {
        brief = buildBrief(db, { project });
      } catch {
        brief = '';
      }
    }

    const repos = linked.flatMap((l) => [l?.name, l?.path]).filter(Boolean);

    let loop = null;
    let loopTemplate = null;
    let ledger = null;
    if (brainGoal) {
      try {
        ensureLoopsSchema(db);
        loop = getGoalLoop(db, brainGoal.id);
        if (loop) {
          loopTemplate = getLoopTemplate(db, loop.templateId);
        }
      } catch {
        loop = null;
        loopTemplate = null;
      }
      if (loop) {
        try {
          ledger = getLoopLedger(db, brainGoal.id);
        } catch {
          ledger = null;
        }
      }
    }

    let goalNotes = [];
    if (includeGoalContext && goal?.id != null) {
      try {
        goalNotes = recentUserNotes(db, goal.id, 10);
      } catch {
        goalNotes = [];
      }
    }

    let prevReplyTail = '';
    try {
      const turns = getTurns(db, id);
      if (Array.isArray(turns) && turns.length > 0) {
        const lastAssistant = [...turns].reverse().find((t) => t?.role === 'assistant') ?? turns[turns.length - 1];
        const replyText = String(lastAssistant?.text ?? lastAssistant?.reply ?? lastAssistant?.output ?? '');
        if (replyText) prevReplyTail = replyText.slice(-800);
      }
    } catch {
      prevReplyTail = '';
    }

    let sessionOrigin = null;
    try {
      sessionOrigin = getSessionOrigins(db, [id]).get(id)?.origin ?? null;
    } catch {
      sessionOrigin = null;
    }

    const skipBrainForOrigin = sessionOrigin === 'retro' || sessionOrigin === 'job';
    const resolvedBrainProject = project ?? brainGoal?.project ?? null;
    const allBrainRepos = [
      ...repos,
      ...(brainGoal?.repo ? [brainGoal.repo] : []),
    ];
    const brainResult = skipBrainForOrigin
      ? { block: '', items: [], injectedIds: [], tokenEst: 0, confidence: 0 }
      : prepareBrainDelivery(db, {
          sessionId: id,
          prompt,
          prevReplyTail,
          goal: brainGoal,
          loop,
          loopTemplate,
          ledger,
          project: resolvedBrainProject,
          repos: allBrainRepos,
        });

    const note = buildTurnNoteImpl({
      planningSources: isBatchPlanPrompt(prompt) ? planningHistory(getTurns(db, id)) : [],
      workspace,
      prompt,
      project,
      linked,
      brief,
      goal: includeGoalContext ? goal : null,
      goalNotes,
      priorSessions,
      brainBlock: brainResult.block,
      loop: includeGoalContext && goal ? loop : null,
      loopTemplate: includeGoalContext && goal ? loopTemplate : null,
      includeNextSteps: true,
      includeAdaptiveCli: ['user','coordinator','loop_step'].includes(sessionOrigin),
      // Human chats follow the `reviewCards` setting (always|auto|off, read per turn so toggles apply
      // immediately); batch/job/retro workers never get review cards.
      includeChatReview: sessionOrigin == null || sessionOrigin === 'user',
      reviewCards: sessionOrigin == null || sessionOrigin === 'user' ? readReviewCardMode(workspace) : 'off',
    });

    const onPromptDelivered = event => {
      const sources = {
        brief,
        goalContext: includeGoalContext && goal?.context ? goal.context : '',
        goalNotes: goalNotes.map((n) => n?.data ?? n ?? '').join('\n'),
        brain: brainResult.block,
        totalNote: note,
      };
      if (skipBrainForOrigin) instrumentTurnContext(db, { sessionId: id, goalId: brainGoal?.id, sources });
      else brainResult.onPromptDelivered(event, sources);
    };

    return { dirs, note, onPromptDelivered };
  };

  const startGoalSession = async (
    goalId,
    {
      prompt = '',
      engine = null,
      model = null,
      effort = null,
      stepEffects = null,
      parentId = null,
      origin = null,
      stepKey = null,
      author = null,
    } = {},
  ) => {
    const resolvedEngine = normalizeEngineId(engine) || 'claude';
    if (isUnattended) assertUnattendedEngine(resolvedEngine, unattendedEngines);
    const sessionEffort = validateEffort(resolvedEngine, effort);
    const goal = requireGoal(db, goalId);
    if (!isOpen(goal)) {
      throw new RelieApiError(`Goal #${goal.id} is not open (${goal.status})`, 400);
    }

    const now = new Date().toISOString();
    const id = `sess-${randomUUID()}`;
    const resolvedModel = resolveModelFor(resolvedEngine, model);
    const cleanParentId = typeof parentId === 'string' && parentId.trim() !== '' ? parentId.trim() : null;
    const effectivePrompt =
      typeof prompt === 'string' && prompt.trim() !== ''
        ? prompt
        : `Work on goal #${goal.id}: ${goal.title}`;

    const priorDirs = (() => {
      try {
        const parent = cleanParentId ? getSession(db, cleanParentId) : null;
        if (parent && Array.isArray(parent.dirs) && parent.dirs.length > 0) return parent.dirs;
        const latest = listGoalSessions(db, goal.id, { includeClosed: true }).find((s) => Array.isArray(s.dirs) && s.dirs.length > 0);
        return latest ? latest.dirs : [];
      } catch {
        return [];
      }
    })();

    const sessionTitle =
      typeof prompt === 'string' && prompt.trim() !== ''
        ? deriveTitle(prompt, goal.title)
        : goal.title;
    createSessionDb(db, {
      id,
      effort: sessionEffort,
      title: sessionTitle,
      engine: resolvedEngine,
      project: goal.project ?? null,
      goalId: goal.id,
      parentId: cleanParentId,
      now,
    });
    const resolvedOrigin = origin || (isUnattended ? 'unknown' : 'user');
    recordSessionOrigin(db, {
      sessionId: id,
      origin: resolvedOrigin,
      parentSessionId: cleanParentId,
      stepKey: stepKey ?? null,
      now,
    });
    if (resolvedModel) {
      db.prepare('UPDATE sessions SET model = ?1 WHERE id = ?2').run(resolvedModel, id);
    }
    autoStatus(db, goal.id, 'working', { session: id, now });

    const { dirs, note, onPromptDelivered } = prepareTurn(id, {
      prompt: effectivePrompt,
      project: goal.project ?? null,
      initialDirs: priorDirs,
      goalId: goal.id,
      includeGoalContext: true,
    });
    if (Array.isArray(stepEffects)) {
      sessionEffects.set(id, stepEffects);
    }
    const resolvedAuthor =
      author || (resolvedOrigin === 'user' ? 'human' : resolvedOrigin === 'agent' ? 'agent' : 'system');
    const sendOpts = { dirs, author: resolvedAuthor, onPromptDelivered };
    if (resolvedModel) sendOpts.model = resolvedModel;
    if (sessionEffort) sendOpts[resolvedEngine === 'codex' ? 'reasoningEffort' : 'effort'] = sessionEffort;
    if (note) sendOpts.note = note;
    dispatchTurn(id, effectivePrompt, sendOpts);

    const session = getSession(db, id);
    return { id, project: goal.project ?? null, raw: { session, goalId: goal.id } };
  };

  let reviewActions = null;
  const api = {
    isStandalone: true,
    available: () => true,
    reachable: async () => true,

    models: async () => {
      const agyModels =
        typeof refreshAgyModels === 'function'
          ? await refreshAgyModels(workspace, { env, force: false })
          : null;
      return loadWorkspaceModels(workspace, { readCodexModels, agyModels });
    },

    refreshModels: async () => {
      const agyModels =
        typeof refreshAgyModels === 'function'
          ? await refreshAgyModels(workspace, { env, force: true })
          : null;
      return loadWorkspaceModels(workspace, { readCodexModels, agyModels });
    },

    skills: async () => listWorkspaceSkills(workspace),

    links: async () => readLinks(),

    addLink: async (name, path, { project = null } = {}) => {
      const clean = String(name ?? '').trim().replace(/^@+/, '');
      if (!clean) throw new RelieApiError('Link name cannot be empty', 400);
      if (!path) throw new RelieApiError('Link path cannot be empty', 400);
      const now = new Date().toISOString();
      db.prepare('INSERT OR REPLACE INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(
        clean,
        String(path),
        now,
      );
      if (project) tagProjectItemDb(db, { kind: 'link', ref: clean, project });
      return { name: clean, path: String(path), project: project ?? null };
    },

    updateLink: async (name, { path, project, rename } = {}) => {
      const clean = String(name ?? '').trim().replace(/^@+/, '');
      const existing = db.prepare('SELECT name, path FROM links WHERE name = ?1 COLLATE NOCASE').get(clean);
      if (!existing) throw new RelieApiError(`Link @${clean} not found`, 404);
      const nextName = rename ? String(rename).trim().replace(/^@+/, '') : existing.name;
      const nextPath = path !== undefined ? String(path) : existing.path;
      db.prepare('UPDATE links SET name = ?2, path = ?3 WHERE name = ?1').run(existing.name, nextName, nextPath);
      if (rename && nextName !== existing.name) {
        db.prepare("UPDATE project_items SET ref = ?2 WHERE kind = 'link' AND ref = ?1").run(existing.name, nextName);
      }
      if (project !== undefined) {
        tagProjectItemDb(db, { kind: 'link', ref: nextName, project });
      }
      return { name: nextName, path: nextPath };
    },

    deleteLink: async (name) => {
      const clean = String(name ?? '').trim().replace(/^@+/, '');
      const res = db.prepare('DELETE FROM links WHERE name = ?1 COLLATE NOCASE').run(clean);
      if (res.changes === 0) throw new RelieApiError(`Link @${clean} not found`, 404);
      db.prepare("DELETE FROM project_items WHERE kind = 'link' AND ref = ?1 COLLATE NOCASE").run(clean);
      return { ok: true };
    },

    listProjects: async () => listProjectMeta(db),

    setProject: async (name, { category, archived } = {}) => {
      setProjectMeta(db, { name, category, archived });
      return { ok: true, name };
    },

    renameProject: async (oldName, newName) => {
      renameProjectDb(db, oldName, newName);
      return { ok: true, oldName, newName };
    },

    deleteProject: async (name) => {
      deleteProjectDb(db, name);
      return { ok: true, name };
    },

    tagProjectItem: async ({ kind, ref, project }) => {
      tagProjectItemDb(db, { kind, ref, project });
      return { ok: true };
    },

    untagProjectItem: async ({ kind, ref, project }) => {
      untagProjectItemDb(db, { kind, ref, project });
      return { ok: true };
    },

    listNotes: async () => listNotesDb(db),

    addNote: async (text) => {
      try {
        const id = addNoteDb(db, text);
        return { id };
      } catch (err) {
        throw new RelieApiError(err.message, 400);
      }
    },

    updateNote: async (id, text) => {
      try {
        const ok = updateNoteDb(db, Number(id), text);
        if (!ok) throw new RelieApiError(`Note #${id} not found`, 404);
        return { ok: true };
      } catch (err) {
        if (err instanceof RelieApiError) throw err;
        throw new RelieApiError(err.message, 400);
      }
    },

    deleteNote: async (id) => {
      const ok = deleteNoteDb(db, Number(id));
      if (!ok) throw new RelieApiError(`Note #${id} not found`, 404);
      return { ok: true };
    },

    listMemories: async ({ project = null, repos = [], repo = null } = {}) => {
      ensureMemoriesSchema(db);
      const repoList = Array.isArray(repos) ? [...repos] : repos ? [repos] : [];
      if (repo) repoList.push(repo);
      return listMemoriesDb(db, { project, repos: repoList });
    },

    saveMemory: async (input = {}) => {
      ensureMemoriesSchema(db);
      try {
        return upsertMemory(db, input ?? {});
      } catch (err) {
        throw new RelieApiError(err.message, 400);
      }
    },

    deleteMemory: async (target) => {
      ensureMemoriesSchema(db);
      let resolved = target;
      if (typeof target === 'string' && /^\d+$/.test(target.trim())) {
        resolved = Number(target.trim());
      } else if (typeof target === 'number' && (!Number.isInteger(target) || target <= 0)) {
        throw new RelieApiError(`Invalid memory id: ${target}`, 400);
      }
      let ok;
      try {
        ok = deleteMemoryDb(db, resolved);
      } catch (err) {
        throw new RelieApiError(err.message, 400);
      }
      if (!ok) throw new RelieApiError('Memory not found', 404);
      return { ok: true };
    },

    plugins: async () => listWorkspacePlugins(workspace),

    getSettings: async () => {
      const base = workspace
        ? getConfigurableSettings(workspace)
        : {
            ...settings,
            effectiveClaudePermissionMode: settings.permissionMode,
            effectiveAgyPermissionMode: settings.agyPermissionMode || settings.permissionMode,
            effectiveCodexPermissionMode: settings.codexPermissionMode || settings.permissionMode,
            effectiveWorkerPermissionMode: effectiveWorkerMode(),
          };
      if (!isUnattended) return base;
      const workerMode = effectiveWorkerMode();
      return {
        ...base,
        permissionMode: workerMode,
        effectiveClaudePermissionMode: workerMode,
        effectiveWorkerPermissionMode: workerMode,
      };
    },

    patchSettings: async (patch = {}) => {
      if (patch && typeof patch === 'object') {
        const toPersist = {};
        if (patch.defaultAgent !== undefined) {
          try {
            const normalized = normalizeDefaultAgent(patch.defaultAgent);
            settings.defaultAgent = normalized;
            toPersist.defaultAgent = normalized;
          } catch (err) {
            throw new RelieApiError(err.message, 400);
          }
        }
        if (typeof patch.claudeModel === 'string') {
          settings.claudeModel = patch.claudeModel;
          toPersist.claudeModel = patch.claudeModel;
        }
        if (typeof patch.agyModel === 'string') {
          settings.agyModel = patch.agyModel;
          toPersist.agyModel = patch.agyModel;
        }
        if (typeof patch.codexModel === 'string') {
          settings.codexModel = patch.codexModel;
          toPersist.codexModel = patch.codexModel;
        }
        if (patch.codexReasoningEffort !== undefined) {
          try {
            const normalized = normalizeCodexReasoningEffort(patch.codexReasoningEffort);
            settings.codexReasoningEffort = normalized;
            toPersist.codexReasoningEffort = normalized;
          } catch (err) {
            throw new RelieApiError(err.message, 400);
          }
        }
        if (patch.permissionMode !== undefined) {
          try {
            const normalized = normalizePermissionMode(patch.permissionMode);
            settings.permissionMode = normalized;
            toPersist.permissionMode = normalized;
          } catch (err) {
            throw new RelieApiError(err.message, 400);
          }
        }
        if (patch.agyPermissionMode !== undefined) {
          try {
            const normalized = normalizePermissionMode(patch.agyPermissionMode, { allowEmpty: true });
            settings.agyPermissionMode = normalized;
            toPersist.agyPermissionMode = normalized;
            if (normalized !== 'bypassPermissions') {
              toPersist.agyDangerouslySkipPermissions = false;
            }
          } catch (err) {
            throw new RelieApiError(err.message, 400);
          }
        }
        if (patch.codexPermissionMode !== undefined) {
          try {
            const normalized = normalizePermissionMode(patch.codexPermissionMode, { allowEmpty: true });
            settings.codexPermissionMode = normalized;
            toPersist.codexPermissionMode = normalized;
          } catch (err) {
            throw new RelieApiError(err.message, 400);
          }
        }
        if (patch.workerPermissionMode !== undefined) {
          try {
            const normalized = normalizePermissionMode(patch.workerPermissionMode, {
              allowEmpty: true,
              allowBypass: false,
            });
            settings.workerPermissionMode = normalized;
            toPersist.workerPermissionMode = normalized;
          } catch (err) {
            throw new RelieApiError(err.message, 400);
          }
        }
        if (typeof patch.agyDangerouslySkipPermissions === 'boolean') {
          toPersist.agyDangerouslySkipPermissions = patch.agyDangerouslySkipPermissions;
          if (patch.agyPermissionMode === undefined) {
            settings.agyPermissionMode = patch.agyDangerouslySkipPermissions ? 'bypassPermissions' : '';
            toPersist.agyPermissionMode = settings.agyPermissionMode;
          }
        }
        if (workspace && Object.keys(toPersist).length > 0) {
          writeWorkspaceSettings(workspace, toPersist);
        }
      }
      const next = workspace
        ? getConfigurableSettings(workspace)
        : {
            ...settings,
            effectiveClaudePermissionMode: settings.permissionMode,
            effectiveAgyPermissionMode: settings.agyPermissionMode || settings.permissionMode,
            effectiveCodexPermissionMode: settings.codexPermissionMode || settings.permissionMode,
            effectiveWorkerPermissionMode: effectiveWorkerMode(),
          };
      const workerMode = isUnattended ? effectiveWorkerMode() : null;
      return {
        ok: true,
        settings: isUnattended
          ? {
              ...next,
              permissionMode: workerMode,
              effectiveClaudePermissionMode: workerMode,
              effectiveWorkerPermissionMode: workerMode,
            }
          : next,
      };
    },

    createSession: async ({
      prompt,
      engine = null,
      project = null,
      model = null,
      effort = null,
      dirs = null,
      loopId = null,
      chrome = false,
      goalId = null,
      brainGoalId = null,
      returnRequest = null,
      review = null,
      parentId = null,
      permissionMode = null,
      origin = null,
      author = null,
      routingRole = null,
    } = {}) => {
      if (typeof prompt !== 'string' || prompt.trim() === '') {
        throw new RelieApiError('Prompt must be a non-empty string', 400);
      }
      const resolvedEngine = normalizeEngineId(engine) || 'claude';
      if (isUnattended) assertUnattendedEngine(resolvedEngine, unattendedEngines);
      const sessionEffort = validateEffort(resolvedEngine, effort);
      const now = new Date().toISOString();
      // A returned child runs in exactly the mode it inherits from its parent, never a wider one.
      if (returnRequest != null && (origin !== 'agent' || !parentId ||
          (permissionMode ?? null) !== parentInheritedMode(parentId) ||
          requestTurn(db, parentId) !== returnRequest)) {
        throw new RelieApiError('Delegation no longer matches the parent turn', 409);
      }
      // Registration must still be valid right before the insert, so it runs again after any await.
      const assertReturnTarget = () => {
        if (returnRequest == null) return;
        const owner = db.prepare('SELECT status, goal_id AS goalId FROM sessions WHERE id = ?1').get(parentId);
        const turn = db.prepare('SELECT session_id AS sid, role FROM turns WHERE id = ?1').get(returnRequest);
        const explicitGoal = goalId != null && goalId !== '';
        if (owner?.status !== 'running' || turn?.sid !== parentId || turn.role !== 'user' ||
            requestTurn(db, parentId) !== returnRequest || (explicitGoal && String(owner.goalId ?? '') !== String(goalId))) {
          throw new RelieApiError('Delegation no longer matches the parent turn', 409);
        }
      };
      assertReturnTarget();
      if (review && returnRequest != null) {
        const actual = await reviewTarget(db,parentId,review.writer);
        if (review.head !== actual.head || review.integration !== actual.integration || requestTurn(db,parentId) !== returnRequest)
          throw new RelieApiError('Review target changed before dispatch',409);
        assertReturnTarget();
      }
      const goalTitle = origin === 'agent' ? null : parseGoalPrompt(prompt);
      let resolvedGoalId = null;
      if (goalTitle) {
        resolvedGoalId = addGoal(db, { project, title: goalTitle, now });
      } else if (goalId != null && goalId !== '') {
        resolvedGoalId = requireGoal(db, goalId).id;
      }
      if (resolvedGoalId != null && loopId != null) {
        ensureLoopsSchema(db);
        const tpl = getLoopTemplate(db, loopId);
        if (tpl) {
          attachGoalLoop(db, { goalId: resolvedGoalId, templateId: tpl.id, now });
          // The template's steps become this goal's own checklist; bookkeeping must not fail the create.
          try {
            seedLoopLedger(db, resolvedGoalId, { now });
          } catch {
            // getLoopLedger still merges the template steps on read.
          }
        }
      }
      assertReturnTarget();
      const id = `sess-${randomUUID()}`;
      const resolvedModel = resolveModelFor(resolvedEngine, model);
      const title = deriveTitle(prompt);
      const cleanParentId = typeof parentId === 'string' && parentId.trim() !== '' ? parentId.trim() : null;
      const cleanPermissionMode =
        typeof permissionMode === 'string' && permissionMode.trim() !== '' ? permissionMode.trim() : null;
      const resolvedOrigin = origin || (isUnattended ? 'unknown' : 'user');
      const resolvedAuthor =
        author || (resolvedOrigin === 'user' ? 'human' : resolvedOrigin === 'agent' ? 'agent' : 'system');

      createSessionDb(db, {
        id,
        effort: sessionEffort,
        title,
        engine: resolvedEngine,
        project,
        goalId: resolvedGoalId,
        parentId: cleanParentId,
        permissionMode: cleanPermissionMode,
        now,
      });
      recordSessionOrigin(db, {
        sessionId: id,
        origin: resolvedOrigin,
        parentSessionId: cleanParentId,
        now,
      });
      if (resolvedModel) {
        db.prepare('UPDATE sessions SET model = ?1 WHERE id = ?2').run(resolvedModel, id);
      }
      if (resolvedGoalId != null) {
        autoStatus(db, resolvedGoalId, 'working', { session: id, now });
        if (goalTitle && !isUnattended) startAutoWorkerImpl(db, { workspace, goalId: resolvedGoalId });
      }

      const resolved = prepareTurn(id, {
        prompt,
        project,
        initialDirs: Array.isArray(dirs) ? dirs : [],
        goalId: resolvedGoalId,
        brainGoalId: brainGoalId != null && brainGoalId !== '' ? Number(brainGoalId) : null,
        includeGoalContext: true,
      });
      const sendOpts = { dirs: resolved.dirs, author: resolvedAuthor };
      if (resolvedModel) sendOpts.model = resolvedModel;
      if (sessionEffort) sendOpts[resolvedEngine === 'codex' ? 'reasoningEffort' : 'effort'] = sessionEffort;
      if (cleanPermissionMode) sendOpts.permissionMode = cleanPermissionMode;
      sendOpts.onPromptDelivered = resolved.onPromptDelivered;
      if (routingRole) sendOpts.routingRole = routingRole;
      if (resolved.note) sendOpts.note = resolved.note;
      if (chrome === true) sendOpts.chrome = true;
      if (review && returnRequest != null) {
        ensureReviews(db);
        db.prepare('INSERT INTO delegate_reviews(child,writer,integration,head) VALUES (?,?,?,?)')
          .run(id,review.writer,review.integration,review.head);
      }
      if (returnRequest != null) awaitChild(db, parentId, returnRequest, id);
      dispatchTurn(id, prompt, sendOpts);

      const session = getSession(db, id);
      return { id, project: session?.project ?? project ?? null, raw: { session, goalId: resolvedGoalId } };
    },

    startForGoal: startGoalSession,

    sendMessage: async (id, prompt, { queue = null, author = null, brainGoalId = null } = {}) => {
      const existing = requireSession(db, id);
      if (isUnattended) assertUnattendedEngine(existing.engine, unattendedEngines);
      if (typeof prompt !== 'string' || prompt.trim() === '') {
        throw new RelieApiError('Prompt must be a non-empty string', 400);
      }
      const prepareMessage = () => prepareTurn(id, {
        prompt,
        project: existing.project ?? null,
        initialDirs: existing.dirs ?? [],
        goalId: existing.goalId ?? null,
        brainGoalId: brainGoalId != null && brainGoalId !== '' ? Number(brainGoalId) : null,
        includeGoalContext: !getSession(db, id)?.cliId,
      });
      const resolved = prepareMessage();
      const resolvedAuthor = author || (isUnattended ? 'system' : 'human');
      const isReviewReply = /^\s*<review-reply(?:\s[^>]*)?>[\s\S]*<\/review-reply\s*>\s*$/i.test(prompt);
      let prevPrompt = '';
      let prevReplyTail = '';
      let prevTurnId = null;
      let prevMaxTurnId = null;
      let unansweredReview = null;
      if (resolvedAuthor === 'human') {
        try {
          const turns = getTurns(db, id);
          if (Array.isArray(turns) && turns.length > 0) {
            prevMaxTurnId = turns[turns.length - 1]?.id ?? null;
            const lastAssistant = [...turns].reverse().find((t) => t?.role === 'assistant');
            const lastUser = [...turns].reverse().find((t) => t?.role === 'user');
            prevTurnId = lastAssistant?.id ?? lastUser?.id ?? null;
            prevPrompt = String(lastUser?.text ?? lastUser?.prompt ?? '').slice(0, 600);
            prevReplyTail = String(lastAssistant?.text ?? lastAssistant?.reply ?? '').slice(-800);
            if (!isReviewReply) {
              for (let i = turns.length - 1; i >= 0; i -= 1) {
                const t = turns[i];
                if (t?.role === 'user') break;
                if (t?.role !== 'assistant') continue;
                const review = parseReview(String(t.text ?? t.reply ?? ''));
                const hasRec =
                  Array.isArray(review?.questions) &&
                  review.questions.some(
                    (q) =>
                      q &&
                      typeof q === 'object' &&
                      Object.hasOwn(q, 'recommended') &&
                      q.recommended !== undefined &&
                      q.recommended !== null,
                  );
                if (!review || !hasRec) continue;
                const existingOutcome = listSuggestionOutcomes(db, {
                  sessionId: id,
                  artifactId: review.id,
                  rev: review.rev,
                  limit: 1,
                });
                if (existingOutcome.length === 0) {
                  unansweredReview = { review, turnId: t.id ?? null };
                }
                break;
              }
            }
          }
        } catch {
          // ignore
        }
      }
      // Integration checkouts are looked up once, at send time: by the time a queued message runs
      // its returns are already 'delivered', so the queued refresh must keep these dirs.
      let targets = [];
      if (resolvedAuthor === 'agent' && db.prepare("SELECT 1 FROM sqlite_master WHERE name='delegate_writers'").get()) {
        targets = db.prepare(`SELECT DISTINCT w.integration FROM delegate_writers w
          JOIN delegate_returns d ON d.child=w.child
          WHERE d.parent=? AND d.state='sending' AND w.state='integrated'`).all(id).map(row => row.integration);
      }
      const withTargets = (r) => ({ ...r, dirs: [...new Set([...(r.dirs ?? []), ...targets])] });
      const opts = { dirs: withTargets(resolved).dirs, author: resolvedAuthor };
      if (queue != null) opts.queue = queue;
      opts.refreshQueuedTurn = () => withTargets(prepareMessage());
      opts.onPromptDelivered = resolved.onPromptDelivered;
      if (resolved.note) opts.note = resolved.note;
      dispatchTurn(id, prompt, opts);
      if (resolvedAuthor === 'human' && !isReviewReply) {
        let turnN1Id = null;
        try {
          const postTurns = getTurns(db, id);
          if (Array.isArray(postTurns) && postTurns.length > 0) {
            const newTurns = prevMaxTurnId == null
              ? postTurns
              : postTurns.filter((t) => Number(t.id) > Number(prevMaxTurnId));
            const newUserTurn =
              [...newTurns].reverse().find((t) => t?.role === 'user' && t.text === prompt) ??
              [...newTurns].reverse().find((t) => t?.role === 'user');
            turnN1Id = newUserTurn?.id ?? null;
          }
        } catch {
          // ignore
        }
        queueMicrotask(() => {
          let suggestion = null;
          if (unansweredReview) {
            try {
              const classified = classifySuggestionResponse({
                message: prompt,
                review: unansweredReview.review,
              });
              suggestion = { ...classified, review: unansweredReview.review };
              const serializedOption =
                classified.option === null || classified.option === undefined
                  ? null
                  : typeof classified.option === 'string'
                    ? classified.option
                    : JSON.stringify(classified.option);
              recordSuggestionOutcome(db, {
                sessionId: id,
                goalId: existing.goalId ?? null,
                turnId: unansweredReview.turnId,
                artifactId: unansweredReview.review.id,
                rev: unansweredReview.review.rev,
                outcome: classified.outcome,
                option: serializedOption,
                followedRecommended: classified.followedRecommended,
                reasons: classified.reasons,
              });
            } catch {
              // fail-open
            }
          }
          captureCorrectionIfNeeded(db, {
            sessionId: id,
            prompt,
            prevPrompt,
            prevReplyTail,
            goalId: existing.goalId ?? null,
            project: existing.project ?? null,
            turnNId: prevTurnId,
            turnN1Id,
            suggestion,
          });
        });
      }
      return { ok: true, id };
    },

    stopAll: () => {
      for (const id of activeRunner.sessionIds?.() ?? []) {
        denyAndClearSessionApprovals(id, 'Worker stopped');
        activeRunner.stop(id);
        const s = getSession(db, id);
        if (s?.status === 'running') {
          setStatus(db, id, 'idle');
        }
      }
      activeRunner.shutdown?.();
    },

    shutdown: () => {
      activeRunner.shutdown?.();
    },

    stopSession: async (id) => {
      const session = requireSession(db, id);
      denyAndClearSessionApprovals(id, 'Session stopped');
      const stopped = Boolean(activeRunner.stop(id));
      if (!stopped && session.status === 'running') {
        setStatus(db, id, 'idle');
      }
      return { ok: true, stopped };
    },

    stopBackgroundAgents: async (id) => {
      requireSession(db, id);
      const live =
        typeof activeRunner.stopBackgroundAgents === 'function'
          ? activeRunner.stopBackgroundAgents(id)
          : { cancelled: 0, cleared: 0 };
      // Scrub any stale `backgroundAgents` persisted on disk (covers a restarted worker that
      // no longer has an in-memory tracker for this session).
      const scrubbed = workspace ? clearActivityBackgroundAgents(workspace, id) : false;
      return { ok: true, ...live, scrubbed };
    },

    closeSession: async (id) => {
      requireSession(db, id);
      denyAndClearSessionApprovals(id, 'Session closed');
      activeRunner.stop(id);
      clearActivity(workspace, id);
      setStatus(db, id, 'closed');
      db.prepare('DELETE FROM claims WHERE session_id = ?1').run(id);
      return { ok: true };
    },

    getQueue: async (id) => {
      requireSession(db, id);
      return activeRunner.getQueue(id);
    },

    getActivity: async (id) => {
      requireSession(db, id);
      return readActivity(workspace, id);
    },

    backgroundAgents: (id) => activeRunner.backgroundAgents?.(id) ?? 0,

    backgroundCommands: (id) => activeRunner.backgroundCommands?.(id) ?? 0,

    removeQueueItem: async (id, index) => {
      requireSession(db, id);
      const idx = Number(index);
      if (!Number.isInteger(idx) || idx < 0) {
        throw new RelieApiError(`Invalid queue index: ${index}`, 400);
      }
      return activeRunner.removeQueueItem(id, idx);
    },

    setSessionGoal: async (id, goalId = null) => {
      requireSession(db, id);
      const nextGoalId = goalId != null ? requireGoal(db, goalId).id : null;
      setSessionGoalDb(db, id, nextGoalId);
      return { ok: true };
    },

    listApprovals: async () => listPendingApprovals(workspace),

    /** Scoped lazy review evidence and validated review submissions (stale/duplicate rejected). */
    reviewAction: async (id, body = {}) => {
      requireSession(db, id);
      reviewActions ??= createReviewActions({
        db,
        sendMessage: (sid, text, opts) => api.sendMessage(sid, text, opts),
        listApprovals: () => api.listApprovals(),
        answerApproval: (aid, opts) => api.answerApproval(aid, opts),
        generateDetail: detailFromTurn,
      });
      return reviewActions.handle(id, body);
    },

    answerApproval: async (id, { allow, always = false, answers = null, message = null } = {}) => {
      const targetId = id == null ? '' : String(id);
      const pending = targetId
        ? listPendingApprovals(workspace).find((item) => item.id === targetId)
        : null;
      if (!pending) {
        throw new RelieApiError(`Approval ${id} not found`, 404);
      }
      writeApprovalAnswer(workspace, targetId, {
        allow: Boolean(allow),
        ...(always ? { always: true } : {}),
        ...(answers != null ? { answers } : {}),
        ...(message != null ? { message } : {}),
      });
      return { ok: true, id: targetId };
    },

    updateGoal: async (id, patch = {}) => {
      const goal = requireGoal(db, id);
      const hasFields = ['title', 'doneWhen', 'nonGoals', 'rules', 'context', 'maxOpen', 'autopilot'].some(
        (k) => patch[k] !== undefined,
      );
      if (hasFields) {
        updateGoalDb(db, goal.id, patch);
      }
      if (patch.status !== undefined && patch.status !== goal.status) {
        const ok = isClosed(patch.status)
          ? closeGoal(db, goal.id, patch.status)
          : setGoalStatus(db, goal.id, patch.status, { reason: patch.reason ?? '' });
        if (!ok) {
          throw new RelieApiError(`Cannot transition goal #${goal.id} to ${patch.status}`, 400);
        }
      }
      return { ok: true, goal: getGoal(db, goal.id) };
    },

    reopenGoal: async (id, reason = '') => {
      const goal = requireGoal(db, id);
      const ok = reopenGoalDb(db, goal.id, reason);
      if (!ok) {
        throw new RelieApiError(`Cannot reopen goal #${goal.id}`, 400);
      }
      let loopId = null;
      try {
        ensureLoopsSchema(db);
        loopId = getGoalLoop(db, goal.id)?.templateId ?? null;
      } catch {
        loopId = null;
      }
      let postmortem = null;
      try {
        ensurePostmortemsSchema(db);
        const cleanReason = typeof reason === 'string' ? reason.trim() : String(reason ?? '').trim();
        postmortem = createPostmortemDb(db, {
          goalId: goal.id,
          loopId,
          project: goal.project ?? null,
          kind: 'postmortem',
          title: goal.title ? `Goal #${goal.id} reopened: ${goal.title}` : `Goal #${goal.id} reopened`,
          summary: cleanReason || 'Goal reopened',
          status: 'active',
        });
      } catch {
        postmortem = null;
      }
      return { ok: true, goal: getGoal(db, goal.id), postmortem };
    },

    /** Returns pause metadata, session info, parsed `<loop-questions>`, and follow-up turns for a goal. */
    getGoalPause: async (id) => {
      const goal = requireGoal(db, id);
      return readGoalPause(db, goal.id);
    },

    /** Formats structured question answers + message and sends them to the paused session, optionally setting `resumeAfter`. */
    answerGoalPause: async (id, { answers = null, message = '', resumeAfter, author = null } = {}) => {
      const goal = requireGoal(db, id);
      if (isClosed(goal.status)) {
        throw new RelieApiError(`Goal #${goal.id} is closed`, 400);
      }
      const pause = readGoalPause(db, goal.id);
      if (!pause?.paused) {
        throw new RelieApiError(`Goal #${goal.id} is not paused`, 400);
      }
      if (!pause.sessionId) {
        throw new RelieApiError(`Goal #${goal.id} pause has no session to reply to`, 400);
      }

      const text = formatQuestionAnswers(pause.questions, answers, message);
      if (!text) {
        throw new RelieApiError('Answer or message is required', 400);
      }

      ensureLoopsSchema(db);
      const loop = getGoalLoop(db, goal.id);
      let nextState = null;
      if (loop) {
        nextState = { ...(loop.state ?? {}) };
        // The worker resumes the loop once this session's reply finishes (see worker.mjs resumeAfter).
        if (resumeAfter === true) {
          nextState.resumeAfter = { sessionId: pause.sessionId, at: new Date().toISOString() };
        } else if (resumeAfter === false) {
          delete nextState.resumeAfter;
        }
        const pauseObj =
          nextState.pause && typeof nextState.pause === 'object' && !Array.isArray(nextState.pause)
            ? nextState.pause
            : null;
        if (pauseObj && pauseObj.afterTurnId == null) {
          const turns = getTurns(db, pause.sessionId);
          let afterTurnId = 0;
          for (const t of turns) {
            if (isTimestampAtOrBefore(t.createdAt, pause.at)) {
              afterTurnId = t.id;
            }
          }
          nextState.pause = { ...pauseObj, afterTurnId };
        }
      }

      await api.sendMessage(pause.sessionId, text, { author: author || 'human' });

      if (loop && nextState) {
        updateGoalLoopState(db, goal.id, { state: nextState });
      }
      if (nextState?.resumeAfter) touchWorkerWake(workspace);

      return {
        ok: true,
        id: pause.sessionId,
        sessionId: pause.sessionId,
        text,
        resumeAfter: Boolean(nextState?.resumeAfter),
        pause: readGoalPause(db, goal.id),
      };
    },

    /** Stops active sessions for a goal and pauses its loop (or turns autopilot off) until resumed. */
    pauseGoal: async (id, { reason = 'paused by user' } = {}) => {
      const goal = requireGoal(db, id);
      if (isClosed(goal.status)) {
        throw new RelieApiError(`Goal #${goal.id} is closed`, 400);
      }
      ensureLoopsSchema(db);
      const loop = getGoalLoop(db, goal.id);
      const sessionIds = new Set(
        db
          .prepare("SELECT id FROM sessions WHERE goal_id = ?1 AND status != 'closed'")
          .all(goal.id)
          .map((s) => s.id),
      );
      if (loop?.coordinatorSessionId) sessionIds.add(loop.coordinatorSessionId);
      for (const sid of sessionIds) {
        denyAndClearSessionApprovals(sid, 'Paused by user');
        activeRunner.stop?.(sid);
        clearActivity(workspace, sid);
        const s = getSession(db, sid);
        if (s?.status === 'running') {
          setStatus(db, sid, 'idle');
        }
      }
      if (loop) {
        const pauseReason = reason || 'paused by user';
        const now = new Date().toISOString();
        const pauseSessionId = loop.coordinatorSessionId ?? null;
        let afterTurnId = null;
        if (pauseSessionId) {
          const turns = getTurns(db, pauseSessionId);
          afterTurnId = turns.length > 0 ? turns[turns.length - 1].id : 0;
        }
        updateGoalLoopState(db, goal.id, {
          state: {
            ...(loop.state ?? {}),
            paused: true,
            pauseReason,
            pause: {
              reason: pauseReason,
              kind: 'user',
              sessionId: pauseSessionId,
              batchId: null,
              at: now,
              ...(afterTurnId !== null ? { afterTurnId } : {}),
            },
          },
        });
      } else {
        updateGoalDb(db, goal.id, { autopilot: false });
      }
      return { ok: true, goal: getGoal(db, goal.id) };
    },

    /** Clears a paused loop, resets interrupted running sessions, and unblocks/enables autopilot so the next worker tick picks it up. */
    resumeGoal: async (id, { instructions = null, markStepDone = false } = {}) => {
      const goal = requireGoal(db, id);
      if (isClosed(goal.status)) {
        throw new RelieApiError(`Goal #${goal.id} is closed; reopen it instead`, 400);
      }
      const resumeInstructions =
        typeof instructions === 'string' && instructions.trim() ? instructions.trim().slice(0, 4000) : null;
      if (resumeInstructions) {
        // A goal note keeps them visible (and in every later prompt's notes) after the loop has used them.
        addGoalNote(db, goal.id, `Resume instructions: ${resumeInstructions}`);
      }
      ensureLoopsSchema(db);
      const loop = getGoalLoop(db, goal.id);
      const liveIds = new Set(activeRunner.sessionIds?.() ?? []);
      const sessionIds = new Set(
        db
          .prepare("SELECT id FROM sessions WHERE goal_id = ?1 AND status = 'running'")
          .all(goal.id)
          .map((s) => s.id),
      );
      if (loop?.coordinatorSessionId) sessionIds.add(loop.coordinatorSessionId);
      for (const sid of sessionIds) {
        if (!liveIds.has(sid) && getSession(db, sid)?.status === 'running') {
          setStatus(db, sid, 'idle');
          clearActivity(workspace, sid);
        }
      }
      const stepKeyToMark =
        typeof markStepDone === 'string' && markStepDone.trim()
          ? markStepDone.trim()
          : markStepDone === true
            ? resolveCurrentStepKey(db, loop)
            : null;
      const pauseKind = loop?.state?.pause?.kind ?? null;
      if (pauseKind === 'job_approval') {
        approvePendingJobs(db, goal.id);
      }
      if (loop) {
        // `pause` stays until the coordinator continues: its next turn reads `pause.at` to hand over the
        // human follow-up since the pause. Only the pending auto-resume is cleared.
        const {
          resumeAfter: _clearedResumeAfter,
          pendingStops: _approvedNow,
          ...keptState
        } = loop.state ?? {};
        if (pauseKind === 'wait') {
          delete keptState.waitFor;
        }
        if (pauseKind === 'round_cap' && /\+1\s+round/i.test(String(instructions ?? ''))) {
          const tpl = getLoopTemplate(db, loop.templateId);
          const pauseCycleId =
            loop.state?.pause?.cycleId ??
            loop.state?.pause?.cycle ??
            (tpl?.cycles?.length
              ? (cycleStatus(db, goal.id, { cycles: tpl.cycles, steps: tpl.steps }).find((c) => c.state === 'capped')
                  ?.cycle ??
                tpl.cycles[0]?.id ??
                null)
              : null);
          if (pauseCycleId) {
            const baseCap = tpl?.cycles?.find((c) => c.id === pauseCycleId)?.maxRounds ?? 3;
            const prevOverrides =
              keptState.cycleCapOverrides && typeof keptState.cycleCapOverrides === 'object'
                ? keptState.cycleCapOverrides
                : {};
            const currentCap = Number.isInteger(prevOverrides[pauseCycleId])
              ? prevOverrides[pauseCycleId]
              : baseCap;
            keptState.cycleCapOverrides = {
              ...prevOverrides,
              [pauseCycleId]: currentCap + 1,
            };
          }
        }
        // Resuming approves the hard stops this pause asked about, for the next step only.
        const approvedStops = normalizeStopKeys([
          ...(Array.isArray(loop.state?.approvedStops) ? loop.state.approvedStops : []),
          ...(Array.isArray(loop.state?.pendingStops) ? loop.state.pendingStops : []),
        ]);
        delete keptState.approvedStops;
        updateGoalLoopState(db, goal.id, {
          consecutiveFailures: 0,
          state: {
            ...keptState,
            ...(approvedStops.length ? { approvedStops } : {}),
            paused: false,
            pauseReason: null,
            resumedByUser: true,
            resumedAt: new Date().toISOString(),
            // Handed to the coordinator on its next turn, then cleared by the worker.
            ...(resumeInstructions ? { resumeInstructions } : {}),
          },
        });
      }
      if (stepKeyToMark) {
        recordStepFinished(db, goal.id, stepKeyToMark, { ok: true });
      }
      // Clear pending [Review] proposals so human-resumed loops continue instead of re-pausing on review.
      db.prepare("DELETE FROM proposals WHERE goal_id = ?1 AND kind = 'review'").run(goal.id);
      if (!goal.autopilot) {
        updateGoalDb(db, goal.id, { autopilot: true });
      }
      if (goal.status === 'blocked' || goal.status === 'waiting') {
        setGoalStatus(db, goal.id, 'working', { reason: 'resumed by user' });
      }
      const batch = await landWaitingBatch(goal.id);
      reconcileLoopLedger(db, goal.id, { liveSessionIds: liveIds });
      touchWorkerWake(workspace);
      return { ok: true, goal: getGoal(db, goal.id), ...(batch ? { batch } : {}) };
    },

    approveProposal: async (id, { details = null, engine = null } = {}) => {
      if (isUnattended && engine) assertUnattendedEngine(engine, unattendedEngines);
      const taken = takeProposalOrThrow(db, id);
      const session = taken.session ? getSession(db, taken.session) : null;
      const prompt =
        typeof details === 'string' && details.trim() !== ''
          ? `${taken.text}\n\n${details.trim()}`
          : taken.text;
      const resolvedEngine = engine || session?.engine || null;
      const started =
        taken.goal != null
          ? await startGoalSession(taken.goal, { prompt, engine: resolvedEngine })
          : await api.createSession({ prompt, engine: resolvedEngine, project: session?.project ?? null });
      return { ok: true, id: started.id, session: started.id, project: started.project, raw: started.raw };
    },

    dismissProposal: async (id) => {
      takeProposalOrThrow(db, id);
      return { ok: true };
    },

    promoteProposal: async (id, { doneWhen = '', nonGoals = '' } = {}) => {
      const taken = takeProposalOrThrow(db, id);
      const session = taken.session ? getSession(db, taken.session) : null;
      const goalId = addGoal(db, {
        project: session?.project ?? null,
        title: taken.text,
        doneWhen,
        nonGoals,
      });
      if (!isUnattended) startAutoWorkerImpl(db, { workspace, goalId });
      return { goalId };
    },

    listBatches: async (goalId = null) => listBatchesDb(db, goalId),

    getBatch: async (id) => getBatchDb(db, id),

    startBatch: (body) => {
      if (isUnattended && Array.isArray(body?.tasks)) {
        for (const task of body.tasks) {
          if (task?.engine) assertUnattendedEngine(task.engine, unattendedEngines);
        }
      }
      return batchRunner.startBatch(body);
    },

    previewBatchRepo: (body) => batchRunner.previewBatchRepo(body ?? {}),

    mergeBatch: (id, opts = {}) => batchRunner.mergeBatch(id, { override: opts?.override === true }),

    openBatchPr: (id, opts = {}) => batchRunner.openPullRequest(id, { override: opts?.override === true }),

    setBatchFinish: (id, finish) => batchRunner.setFinish(id, finish),

    cancelBatch: (id) => batchRunner.cancelBatch(id),

    resolveBatch: (id, opts = {}) => {
      if (isUnattended && opts?.engine) assertUnattendedEngine(opts.engine, unattendedEngines);
      return batchRunner.resolveBatch(id, opts ?? {});
    },

    /** Relaunches a batch's failed tasks, optionally on another engine/model (`{ engine, model, taskIds }`). */
    retryBatchTasks: (id, opts = {}) => {
      if (isUnattended && opts?.engine) assertUnattendedEngine(opts.engine, unattendedEngines);
      return batchRunner.retryTasks(id, opts ?? {});
    },

    restackBatch: (id) => batchRunner.restackBatch(id),

    setBatchAutonomy: (id, autonomy) => batchRunner.setAutonomy(id, autonomy),

    listReviews: async (id) => {
      const batch = getBatchDb(db, id);
      if (!batch) {
        throw new RelieApiError(`Batch #${id} not found`, 404);
      }
      return {
        batchId: batch.id,
        status: batch.status,
        riskTier: batch.riskTier,
        preflight: batch.preflight,
        reviews: batch.reviews,
      };
    },

    startReview: (id, opts) => batchRunner.startReview(id, opts),

    // Same call shape as the desktop client (`fixWave(id, reviewId)`); an options object also works.
    fixWave: (id, opts = null) => {
      const o = opts != null && typeof opts === 'object' ? opts : { reviewId: opts };
      if (isUnattended && o?.engine) assertUnattendedEngine(o.engine, unattendedEngines);
      return batchRunner.fixWave(id, o);
    },

    /**
     * Resolves once nothing started in this process (turns, queued prompts, batch waves, merges)
     * is still running, after staying idle for `settleMs` (a finished task can start the next wave).
     * A short-lived CLI awaits this so its workers finish before it closes `relie.db`.
     */
    whenIdle: ({ pollMs = 500, settleMs = 1500 } = {}) =>
      new Promise((resolve) => {
        let idleSince = null;
        const tick = () => {
          const busy = Boolean(activeRunner.busy?.()) || Boolean(batchRunner.busy?.());
          const now = Date.now();
          if (busy) idleSince = null;
          else if (idleSince == null) idleSince = now;
          if (idleSince != null && now - idleSince >= settleMs) return resolve();
          setTimeout(tick, pollMs);
        };
        tick();
      }),

    /**
     * Resolves once none of `ids` (nulls dropped) is in `activeRunner.sessionIds()` or has DB
     * status `'running'`, and that has held for `settleMs`. Resolves early on `signal` abort
     * and ignores `batchRunner.busy()`.
     */
    waitForSessions: (ids, opts = {}) => {
      const { pollMs = 500, settleMs = 1500, signal } = opts ?? {};
      const raw =
        ids == null
          ? []
          : typeof ids === 'string'
            ? [ids]
            : Array.isArray(ids)
              ? ids
              : typeof ids[Symbol.iterator] === 'function'
                ? [...ids]
                : [ids];
      const targets = [...new Set(raw.filter((id) => id != null && id !== ''))];
      if (targets.length === 0 || signal?.aborted) return Promise.resolve();

      const statusStmt = db.prepare('SELECT status FROM sessions WHERE id = ?1');
      const isAnyRunning = () => {
        const liveIds = new Set(activeRunner.sessionIds?.() ?? []);
        if (targets.some((id) => liveIds.has(id))) return true;
        return targets.some((id) => statusStmt.get(id)?.status === 'running' || awaitingDelegates(db,id));
      };

      return new Promise((resolve) => {
        let settled = false;
        let idleSince = null;
        let timer = null;

        const done = () => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          signal?.removeEventListener?.('abort', done);
          resolve();
        };

        signal?.addEventListener?.('abort', done, { once: true });

        const tick = () => {
          if (settled) return;
          if (signal?.aborted) return done();
          const running = isAnyRunning();
          if (settled || signal?.aborted) return done();
          const now = Date.now();
          if (running) idleSince = null;
          else if (idleSince == null) idleSince = now;
          if (idleSince != null && now - idleSince >= settleMs) return done();
          timer = setTimeout(tick, pollMs);
        };

        tick();
      });
    },

    reviewProfiles: async () => [
      { id: 'two-stage', label: 'Two-stage review' },
      { id: 'quick', label: 'Quick review' },
    ],

    gateDiff: async () => {
      throw new RelieApiError('Gate diff is not available in standalone mode', 501);
    },

    gateCommit: async () => {
      throw new RelieApiError('Gate commit is not available in standalone mode', 501);
    },

    dismissParked: async (id) => {
      const pid = Number(id);
      if (!Number.isInteger(pid) || pid <= 0) {
        throw new RelieApiError(`Invalid parked id: ${id}`, 400);
      }
      const taken = takeParked(db, pid);
      if (!taken) {
        throw new RelieApiError(`Parked item #${id} not found`, 404);
      }
      return { ok: true };
    },

    listTasks: async ({ all = false } = {}) => {
      if (!all) return listTasks(db);
      return db
        .prepare(
          `SELECT id, title, due, due_time AS dueTime, priority,
                  session_id AS session, project, goal_id AS goal, created_at AS createdAt,
                  done_at AS doneAt, archived
           FROM tasks
           ORDER BY done_at IS NOT NULL, due IS NULL, due, priority DESC, id`,
        )
        .all()
        .map((r) => ({ ...r }));
    },

    addTask: async (input = {}) => {
      const id = addTaskDb(db, input);
      return { id };
    },

    updateTask: async (id, patch = {}) => {
      const ok = updateTaskDb(db, Number(id), patch);
      if (!ok) throw new RelieApiError(`Task #${id} not found`, 404);
      return { ok: true };
    },

    deleteTask: async (id) => {
      const ok = deleteTaskDb(db, Number(id));
      if (!ok) throw new RelieApiError(`Task #${id} not found`, 404);
      return { ok: true };
    },

    completeTask: async (id, done = true) => {
      const tid = Number(id);
      if (!Number.isInteger(tid) || tid <= 0) {
        throw new RelieApiError(`Invalid task id: ${id}`, 400);
      }
      if (done) {
        const ok = completeTask(db, tid);
        if (!ok) throw new RelieApiError(`Task #${id} not found or already done`, 404);
      } else {
        const res = db.prepare('UPDATE tasks SET done_at = NULL WHERE id = ?1').run(tid);
        if (res.changes !== 1) throw new RelieApiError(`Task #${id} not found`, 404);
      }
      return { ok: true };
    },

    limits: async () => {
      const out = {};
      let windows = [];
      let cooldowns = [];
      try {
        windows = listUsageWindows(db);
      } catch {
        windows = [];
      }
      try {
        cooldowns = listPersistedCooldowns(db);
      } catch {
        cooldowns = [];
      }
      if (windows.length === 0) {
        try {
          const rows = db
            .prepare(
              `SELECT engine, pool, win, remaining, status, resets_at, models, updated_at
               FROM usage_limits
               ORDER BY engine, pool, win, updated_at DESC`,
            )
            .all();
          windows = rows.map((row) => {
            let models = [];
            try {
              const parsed = row.models ? JSON.parse(row.models) : [];
              if (Array.isArray(parsed)) models = parsed;
            } catch {
              models = [];
            }
            return {
              engine: row.engine,
              accountId: 'default',
              pool: row.pool || 'default',
              win: row.win || 'default',
              scope: row.win === 'context' ? 'context' : 'subscription',
              remaining: row.remaining,
              status: row.status,
              resetsAt: row.resets_at ?? null,
              models,
              updatedAt: row.updated_at,
            };
          });
        } catch {
          return {};
        }
      }

      const byEngine = new Map();
      for (const w of windows) {
        if (!byEngine.has(w.engine)) byEngine.set(w.engine, []);
        byEngine.get(w.engine).push(w);
      }

      for (const [engine, engWindows] of byEngine) {
        const subWindows = engWindows.filter((w) => w.scope !== 'context');
        const ctxWindows = engWindows.filter((w) => w.scope === 'context');
        const pools = {};
        for (const w of subWindows) {
          const poolKey = w.pool || 'default';
          if (!pools[poolKey]) pools[poolKey] = [];
          pools[poolKey].push({
            accountId: w.accountId ?? 'default',
            pool: poolKey,
            win: w.win,
            scope: w.scope,
            remaining: w.remaining,
            status: w.status,
            resetsAt: w.resetsAt ?? null,
            models: Array.isArray(w.models) ? w.models : [],
            updatedAt: w.updatedAt,
          });
        }
        const sortedSub = [...subWindows].sort((a, b) => {
          const remA = typeof a.remaining === 'number' ? a.remaining : 2;
          const remB = typeof b.remaining === 'number' ? b.remaining : 2;
          if (remA !== remB) return remA - remB;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        });
        const primary = sortedSub[0] ?? engWindows[0];
        const engCooldowns = cooldowns.filter((c) => c.engine === engine);
        out[engine] = {
          pool: primary.pool,
          win: primary.win,
          remaining: primary.remaining,
          status: primary.status,
          resetsAt: primary.resetsAt ?? null,
          updatedAt: primary.updatedAt,
          pools,
          windows: engWindows.map((w) => ({
            accountId: w.accountId ?? 'default',
            pool: w.pool || 'default',
            win: w.win,
            scope: w.scope,
            remaining: w.remaining,
            status: w.status,
            resetsAt: w.resetsAt ?? null,
            models: Array.isArray(w.models) ? w.models : [],
            updatedAt: w.updatedAt,
          })),
          subscription: subWindows.map((w) => ({
            accountId: w.accountId ?? 'default',
            pool: w.pool || 'default',
            win: w.win,
            remaining: w.remaining,
            status: w.status,
            resetsAt: w.resetsAt ?? null,
            models: Array.isArray(w.models) ? w.models : [],
            updatedAt: w.updatedAt,
          })),
          context: ctxWindows.map((w) => ({
            accountId: w.accountId ?? 'default',
            pool: w.pool || 'default',
            win: w.win,
            remaining: w.remaining,
            status: w.status,
            resetsAt: w.resetsAt ?? null,
            updatedAt: w.updatedAt,
          })),
          cooldowns: engCooldowns,
        };
      }
      return out;
    },

    usageSnapshot: async (opts = {}) => readQuotaSnapshot(db, opts),

    collectUsage: async (opts = {}) =>
      collectLocalUsage({ db, workspace, env, ...opts }),

    cooldowns: async () => {
      try {
        return listPersistedCooldowns(db);
      } catch {
        return [];
      }
    },

    setCooldown: async (opts = {}) => setPersistedCooldown(db, opts),

    clearCooldowns: async (opts = {}) => clearPersistedCooldowns(db, opts),

    adaptivePolicy: async (patch = null) =>
      patch && typeof patch === 'object' ? setAdaptivePolicy(db, patch) : getAdaptivePolicy(db),

    adaptiveStats: async (opts = {}) => getAdaptiveStats(db, opts),

    chooseRoute: async (opts = {}) => chooseAdaptiveRoute(db, opts),

    explainDecision: async (id) => explainAdaptiveDecision(db, id),

    taskRecovery: async (opts = {}) => getTaskRecoveryState(db, opts),

    checkpointTask: async (opts = {}) => checkpointTaskApp(db, opts),

    processDueResets: async (opts = {}) => processDueResetsApp(db, opts),

    supervisor: createAgentSupervisor({ db }),

    attach: async (name, bytes) => saveWorkspaceAttachment(workspace, name, bytes),

    attachFromClipboard: async () => {
      throw new RelieApiError('Clipboard image capture requires the Relie desktop app', 501);
    },
  };

  return api;
}
