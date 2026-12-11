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
 * - Root `usage_update` sets `autonomousEnd: true`
 * - Fallback `"Async agent launched"` / `<task-notification>` text tracking until the first `subagent_update`
 */
export function createAcpBackgroundTracker({ now = () => new Date().toISOString() } = {}) {
  let rootSessionId = null;
  /** @type {Map<string, { id: string, title: string, startedAt: string, fallback: boolean }>} */
  const activeAgents = new Map();
  let seenSubagentUpdate = false;
  let fallbackSeq = 0;
  let streamTextBuf = '';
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

  const upsertAgent = (id, title, { fallback = false } = {}) => {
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
    });
    return true;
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
    const state = String(update?.state ?? update?.status ?? '').trim().toLowerCase();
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
      };
    }

    if (kind === 'subagent_spawned') {
      return {
        scope: 'root',
        agentsChanged: handleSubagentState(update, { preferSessionId: false, defaultToRunning: true }),
        autonomousEnd: false,
      };
    }

    if (kind === 'subagent_state_update') {
      return {
        scope: 'root',
        agentsChanged: handleSubagentState(update, { preferSessionId: false }),
        autonomousEnd: false,
      };
    }

    if (kind === 'usage_update') {
      return {
        scope: 'root',
        agentsChanged: false,
        autonomousEnd: true,
      };
    }

    let agentsChanged = false;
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
          agentsChanged = res.changed;
        }
      }
    }

    return {
      scope: 'root',
      agentsChanged,
      autonomousEnd: false,
    };
  };

  const agents = () =>
    Array.from(activeAgents.values(), ({ id, title, startedAt }) => ({
      id,
      title,
      startedAt,
    }));

  const count = () => activeAgents.size;

  return {
    setRootSessionId,
    observe,
    agents,
    count,
  };
}
