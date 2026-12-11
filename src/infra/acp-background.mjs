const RUNNING_STATES = new Set(['running', 'active', 'started', 'in_progress', 'working']);
const INACTIVE_STATES = new Set([
  'idle',
  'unknown',
  'completed',
  'complete',
  'done',
  'finished',
  'stopped',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'disconnected',
  'closed',
  'terminated',
]);

const LAUNCH_MARKER = 'Async agent launched';
const NOTIFICATION_MARKER = '<task-notification>';
const STREAM_TAIL_LEN = 64;

function normalizeTimestamp(value) {
  if (typeof value === 'string' && value) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date().toISOString();
}

function pickString(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function extractChildId(update, { preferSessionId = false } = {}) {
  const keys = preferSessionId
    ? ['sessionId', 'subagentSessionId', 'subagentId', 'agentId', 'id']
    : ['subagentSessionId', 'sessionId', 'subagentId', 'agentId', 'id'];
  const direct = pickString(update, keys);
  if (direct) return direct;
  return pickString(update?.subagent, ['sessionId', 'id']);
}

/** `state` is a string in some shapes and `{ state, stopReason }` in the adapter's real RFD `subagent_update`. */
function readState(update) {
  const raw = update?.state ?? update?.status;
  const inner = raw && typeof raw === 'object' ? (raw.state ?? raw.status) : raw;
  return String(inner ?? '').trim().toLowerCase();
}

function clip(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function extractTitle(update) {
  const direct = pickString(update, ['title', 'name', 'role', 'label', 'description']);
  if (direct) return direct;
  return pickString(update?.subagent, ['title', 'name', 'role', 'label', 'description']);
}

function collectText(value, parts = []) {
  if (typeof value === 'string') {
    if (value) parts.push(value);
    return parts;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, parts);
    return parts;
  }
  if (!value || typeof value !== 'object') return parts;
  if (typeof value.text === 'string') parts.push(value.text);
  if (value.content !== undefined) collectText(value.content, parts);
  if (typeof value.output === 'string') parts.push(value.output);
  if (typeof value.message === 'string') parts.push(value.message);
  return parts;
}

function extractFallbackText(update) {
  const kind = update?.sessionUpdate;
  if (kind === 'agent_message_chunk' || kind === 'user_message_chunk') {
    return {
      isChunk: true,
      text: collectText(update.content ?? update.text ?? '').join(''),
    };
  }
  if (kind === 'tool_call_update' || kind === 'tool_call') {
    const raw = collectText(update.rawOutput).join('\n');
    const content = collectText(update.content).join('\n');
    return {
      isChunk: false,
      text: [raw, content].filter(Boolean).join('\n'),
    };
  }
  return { isChunk: false, text: '' };
}

/**
 * Creates a tracker for ACP background subagents and autonomous turn boundaries.
 *
 * Processes ACP `session/update` params on root and child sessions:
 * - RFD `subagent_update` on root (`update.sessionId` = child; `running` adds, `idle`/`unknown` removes)
 * - AIR `subagent_spawned` / `subagent_state_update` on root
 * - Background shell commands: a shell tool result carrying `_meta.claudeCode.toolResponse.backgroundTaskId`
 *   starts one, and `_meta.terminal_exit` for the same tool call ends it. This needs the client to declare
 *   `_meta.terminal_output`; without the adapter's `terminal_info` there is no end signal, so nothing is tracked.
 * - Root `usage_update` that carries `cost` (the turn's final usage) sets `autonomousEnd: true`;
 *   the intermediate `usage_update`s of a multi-step turn do not.
 * - Fallback `"Async agent launched"` / `<task-notification>` text tracking until the first `subagent_update`
 */
export function createAcpBackgroundTracker({ now = () => new Date().toISOString() } = {}) {
  let rootSessionId = null;
  /** @type {Map<string, { id: string, title: string, startedAt: string, fallback: boolean }>} */
  const activeAgents = new Map();
  let seenSubagentUpdate = false;
  let fallbackSeq = 0;
  let streamTextBuf = '';
  /** Tool calls the adapter described with `terminal_info`: only these report a `terminal_exit`. */
  const terminalAware = new Set();
  /** Command text per tool call, filled as `rawInput` streams in. */
  const toolInfo = new Map();
  const seenFallbackLaunchToolCalls = new Set();
  const seenFallbackEndToolCalls = new Set();

  const currentTimestamp = () => normalizeTimestamp(now());

  const setRootSessionId = (id) => {
    rootSessionId = typeof id === 'string' && id.length > 0 ? id : (id ?? null);
  };

  const resolveScope = (params) => {
    const sid = typeof params?.sessionId === 'string' && params.sessionId.length > 0 ? params.sessionId : null;
    if (rootSessionId != null) {
      if (sid && sid !== rootSessionId) return 'child';
      return 'root';
    }
    if (sid && activeAgents.has(sid)) return 'child';
    return 'root';
  };

  const upsertAgent = (id, title, { fallback = false, kind = 'subagent', extra = null } = {}) => {
    if (!id || (rootSessionId != null && id === rootSessionId)) return false;
    const existing = activeAgents.get(id);
    if (existing) {
      let changed = false;
      if (title && existing.title !== title) {
        existing.title = title;
        changed = true;
      }
      if (existing.fallback && !fallback) {
        existing.fallback = false;
      }
      return changed;
    }
    activeAgents.set(id, {
      id,
      title: title || '',
      startedAt: currentTimestamp(),
      fallback,
      kind,
      ...(extra ?? {}),
    });
    return true;
  };

  /** Records command text and detects background commands starting (task id) and ending (terminal exit). */
  const trackCommands = (update) => {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    const meta = update._meta && typeof update._meta === 'object' ? update._meta : null;
    let changed = false;

    if (toolCallId) {
      if (meta?.terminal_info?.terminal_id) terminalAware.add(toolCallId);

      const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null;
      const toolName = meta?.claudeCode?.toolName;
      if (raw || toolName) {
        const prev = toolInfo.get(toolCallId) ?? {};
        toolInfo.set(toolCallId, {
          toolName: typeof toolName === 'string' ? toolName : prev.toolName,
          command: typeof raw?.command === 'string' && raw.command ? raw.command : prev.command,
          description: typeof raw?.description === 'string' && raw.description ? raw.description : prev.description,
        });
        if (toolInfo.size > 200) toolInfo.delete(toolInfo.keys().next().value);
      }

      const taskId = meta?.claudeCode?.toolResponse?.backgroundTaskId;
      if (typeof taskId === 'string' && taskId && terminalAware.has(toolCallId)) {
        const info = toolInfo.get(toolCallId) ?? {};
        const title = clip(info.description || info.command || 'Background command', 120);
        const id = `cmd:${toolCallId}`;
        if (
          upsertAgent(id, title, {
            kind: 'command',
            extra: { taskId, toolCallId, ...(info.command ? { command: clip(info.command, 300) } : {}) },
          })
        ) {
          changed = true;
        }
      }
    }

    const exitId = meta?.terminal_exit?.terminal_id;
    if (typeof exitId === 'string' && exitId && removeAgent(`cmd:${exitId}`)) {
      changed = true;
    }
    return changed;
  };

  const removeAgent = (id) => {
    if (!id) return false;
    return activeAgents.delete(id);
  };

  const clearFallbackAgents = () => {
    let removed = false;
    for (const [id, entry] of activeAgents) {
      if (entry.fallback) {
        activeAgents.delete(id);
        removed = true;
      }
    }
    return removed;
  };

  const removeFallbackAgent = (preferredId = '') => {
    if (preferredId && activeAgents.has(preferredId) && activeAgents.get(preferredId)?.fallback) {
      activeAgents.delete(preferredId);
      return true;
    }
    for (const [id, entry] of activeAgents) {
      if (entry.fallback) {
        activeAgents.delete(id);
        return true;
      }
    }
    return false;
  };

  const scanFallbackText = (text, { title = '', toolCallId = '' } = {}) => {
    if (!text) return { changed: false, remainder: '' };
    let changed = false;
    let recordedLaunch = false;
    let recordedEnd = false;
    let pos = 0;

    while (pos < text.length) {
      const launchIdx = text.indexOf(LAUNCH_MARKER, pos);
      const notifyIdx = text.indexOf(NOTIFICATION_MARKER, pos);
      if (launchIdx === -1 && notifyIdx === -1) break;

      if (launchIdx !== -1 && (notifyIdx === -1 || launchIdx < notifyIdx)) {
        const tail = text.slice(launchIdx + LAUNCH_MARKER.length);
        const idMatch = tail.match(/^\s*[^\n]{0,80}?\bagentId:\s*([A-Za-z0-9._-]+)/);
        const parsedId = idMatch ? idMatch[1] : '';
        if (!toolCallId || !seenFallbackLaunchToolCalls.has(toolCallId)) {
          const agentId = parsedId || `fallback-${++fallbackSeq}`;
          if (upsertAgent(agentId, title || 'Background agent', { fallback: true })) {
            changed = true;
          }
          recordedLaunch = true;
        }
        pos = launchIdx + LAUNCH_MARKER.length;
      } else {
        const tail = text.slice(notifyIdx + NOTIFICATION_MARKER.length);
        const taskIdMatch = tail.match(/<task-id>\s*([^<\s]+)\s*<\/task-id>/i);
        const preferredId = taskIdMatch ? taskIdMatch[1] : '';
        if (!toolCallId || !seenFallbackEndToolCalls.has(toolCallId)) {
          if (removeFallbackAgent(preferredId)) {
            changed = true;
          }
          recordedEnd = true;
        }
        pos = notifyIdx + NOTIFICATION_MARKER.length;
      }
    }

    if (recordedLaunch && toolCallId) seenFallbackLaunchToolCalls.add(toolCallId);
    if (recordedEnd && toolCallId) seenFallbackEndToolCalls.add(toolCallId);

    return { changed, remainder: text.slice(pos) };
  };

  const handleSubagentState = (update, { preferSessionId = false, defaultToRunning = false } = {}) => {
    seenSubagentUpdate = true;
    streamTextBuf = '';
    let changed = clearFallbackAgents();
    const childId = extractChildId(update, { preferSessionId });
    const state = readState(update);
    const title = extractTitle(update);

    if (INACTIVE_STATES.has(state)) {
      if (removeAgent(childId)) changed = true;
    } else if (RUNNING_STATES.has(state) || defaultToRunning) {
      if (upsertAgent(childId, title, { fallback: false })) changed = true;
    }
    return changed;
  };

  const observe = (params) => {
    const scope = resolveScope(params);
    const update = params?.update;
    if (!update || typeof update !== 'object') {
      return { scope, agentsChanged: false, autonomousEnd: false };
    }

    if (scope === 'child') {
      return { scope: 'child', agentsChanged: false, autonomousEnd: false };
    }

    const kind = update.sessionUpdate;
    if (kind === 'subagent_update') {
      return {
        scope: 'root',
        agentsChanged: handleSubagentState(update, { preferSessionId: true }),
        autonomousEnd: false,
        bookkeeping: true,
      };
    }

    if (kind === 'subagent_spawned') {
      return {
        scope: 'root',
        agentsChanged: handleSubagentState(update, { preferSessionId: false, defaultToRunning: true }),
        autonomousEnd: false,
        bookkeeping: true,
      };
    }

    if (kind === 'subagent_state_update') {
      return {
        scope: 'root',
        agentsChanged: handleSubagentState(update, { preferSessionId: false }),
        autonomousEnd: false,
        bookkeeping: true,
      };
    }

    if (kind === 'usage_update') {
      // Only the turn's final usage carries `cost`; a multi-step turn emits plain usage_updates between steps.
      return {
        scope: 'root',
        agentsChanged: false,
        autonomousEnd: update.cost != null,
      };
    }

    let agentsChanged = false;
    let bookkeeping = false;
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      if (trackCommands(update)) agentsChanged = true;
      // A bare `terminal_exit` is a notification, not activity: it must not open an autonomous turn.
      bookkeeping =
        Boolean(update._meta?.terminal_exit) &&
        update.status === undefined &&
        update.content === undefined &&
        update.title === undefined;
    }
    if (!seenSubagentUpdate) {
      const { isChunk, text } = extractFallbackText(update);
      if (text) {
        if (isChunk) {
          streamTextBuf += text;
          const res = scanFallbackText(streamTextBuf);
          agentsChanged = res.changed;
          streamTextBuf = res.remainder.slice(-STREAM_TAIL_LEN);
        } else {
          const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
          const title = typeof update.title === 'string' ? update.title.trim() : '';
          const res = scanFallbackText(text, { title, toolCallId });
          agentsChanged = agentsChanged || res.changed;
        }
      }
    }

    return {
      scope: 'root',
      agentsChanged,
      autonomousEnd: false,
      ...(bookkeeping ? { bookkeeping: true } : {}),
    };
  };

  const agents = () =>
    Array.from(activeAgents.values(), ({ id, title, startedAt, kind, command }) => ({
      id,
      title,
      startedAt,
      kind: kind || 'subagent',
      ...(command ? { command } : {}),
    }));

  const count = () => activeAgents.size;

  /** Removes every tracked agent (subagents and background commands). Returns how many were removed. */
  const clear = () => {
    const removed = activeAgents.size;
    activeAgents.clear();
    return removed;
  };

  return {
    setRootSessionId,
    observe,
    agents,
    count,
    remove: removeAgent,
    clear,
  };
}
