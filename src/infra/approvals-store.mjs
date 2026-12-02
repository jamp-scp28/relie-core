import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ANSWERS_FALLBACK_DIR = '_answers';
const ANSWER_SUFFIX = '.answer.json';

function safeSegment(value) {
  return String(value).replace(/[\\/]/g, '_');
}

function approvalsRoot(ws) {
  if (!ws) return null;
  return join(ws, '.relie-core', 'approvals');
}

function sessionDir(ws, sessionId) {
  const root = approvalsRoot(ws);
  if (!root || !sessionId) return null;
  return join(root, safeSegment(sessionId));
}

function pendingPath(ws, sessionId, id) {
  const dir = sessionDir(ws, sessionId);
  if (!dir || !id) return null;
  return join(dir, `${safeSegment(id)}.json`);
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function listSubdirs(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function readSessionPending(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.json') || entry.name.endsWith(ANSWER_SUFFIX)) continue;
    const parsed = readJsonSafe(join(dir, entry.name));
    if (parsed && parsed.id && parsed.sessionId) {
      items.push(parsed);
    }
  }
  return items;
}

/**
 * Writes a pending approval file at `<workspace>/.relie-core/approvals/<sessionId>/<id>.json`.
 */
export function writePendingApproval(ws, item) {
  if (!ws || !item || typeof item !== 'object' || !item.id || !item.sessionId) {
    return false;
  }
  const filePath = pendingPath(ws, item.sessionId, item.id);
  if (!filePath) return false;

  const record = {
    id: String(item.id),
    sessionId: String(item.sessionId),
    tool: item.tool ?? null,
    input: item.input ?? null,
    summary: item.summary ?? '',
    ...(item.questions !== undefined ? { questions: item.questions } : {}),
    ...(item.suggestions !== undefined ? { suggestions: item.suggestions } : {}),
    createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : new Date().toISOString(),
  };

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(record), 'utf8');
  return true;
}

/**
 * Lists pending approvals for `ws` (or a specific `sessionId`), sorted oldest first.
 */
export function listPendingApprovals(ws, sessionId = null) {
  const root = approvalsRoot(ws);
  if (!root) return [];

  let items = [];
  if (sessionId) {
    const dir = sessionDir(ws, sessionId);
    items = dir ? readSessionPending(dir) : [];
  } else {
    for (const name of listSubdirs(root)) {
      if (name === ANSWERS_FALLBACK_DIR) continue;
      items.push(...readSessionPending(join(root, name)));
    }
  }

  items.sort((a, b) => {
    const ta = Date.parse(a.createdAt ?? '') || 0;
    const tb = Date.parse(b.createdAt ?? '') || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });

  return items;
}

function findPendingFile(ws, id) {
  const root = approvalsRoot(ws);
  if (!root || !id) return null;
  const safeId = safeSegment(id);
  const targetName = `${safeId}.json`;

  for (const name of listSubdirs(root)) {
    if (name === ANSWERS_FALLBACK_DIR) continue;
    const dir = join(root, name);
    const candidate = join(dir, targetName);
    if (readJsonSafe(candidate)) {
      return { dir, pendingFile: candidate };
    }
  }
  return null;
}

/**
 * Records an answer for approval `id` and removes its pending file if present.
 */
export function writeApprovalAnswer(ws, id, answer = {}) {
  const root = approvalsRoot(ws);
  if (!root || !id) return false;

  const safeId = safeSegment(id);
  const found = findPendingFile(ws, id);
  const targetDir = found ? found.dir : join(root, ANSWERS_FALLBACK_DIR);
  const answerFile = join(targetDir, `${safeId}${ANSWER_SUFFIX}`);

  const payload = {
    allow: Boolean(answer?.allow),
    ...(answer?.message != null ? { message: answer.message } : {}),
    ...(answer?.answers != null ? { answers: answer.answers } : {}),
    ...(answer?.always != null ? { always: Boolean(answer.always) } : {}),
    answeredAt: typeof answer?.answeredAt === 'string' && answer.answeredAt ? answer.answeredAt : new Date().toISOString(),
  };

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(answerFile, JSON.stringify(payload), 'utf8');

  if (found) {
    try {
      rmSync(found.pendingFile, { force: true });
    } catch {
      // Ignore if already removed concurrently
    }
  }

  return true;
}

/**
 * Reads the recorded answer for approval `id`, or returns `null` if unanswered.
 */
export function readApprovalAnswer(ws, id) {
  const root = approvalsRoot(ws);
  if (!root || !id) return null;
  const targetName = `${safeSegment(id)}${ANSWER_SUFFIX}`;

  for (const name of listSubdirs(root)) {
    const parsed = readJsonSafe(join(root, name, targetName));
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Removes all pending approvals and answers for `sessionId`.
 */
export function clearSessionApprovals(ws, sessionId) {
  const dir = sessionDir(ws, sessionId);
  if (!dir) return false;
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
