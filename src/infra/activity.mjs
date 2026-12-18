import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_BULLETS = 20;
const MAX_LOGS = 40;
const MAX_THOUGHT_CHARS = 400;

function formatLogTime(iso) {
  const str = typeof iso === 'string' ? iso : new Date().toISOString();
  const m = str.match(/T(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : new Date().toISOString().slice(11, 19);
}

export function formatActivityLog(glyph, text, iso = new Date().toISOString()) {
  const clean = truncate(firstLine(String(text ?? '')), 100);
  if (!clean) return '';
  return `${formatLogTime(iso)} ${glyph} ${clean}`;
}

function appendLog(prevLogs, glyph, text, iso, { replacePlaceholder = null } = {}) {
  const logs = Array.isArray(prevLogs) ? [...prevLogs] : [];
  const clean = truncate(firstLine(String(text ?? '')), 100);
  if (!clean) return logs.slice(-MAX_LOGS);
  const body = `${glyph} ${clean}`;
  const last = logs[logs.length - 1] ?? '';
  const lastBody = last.replace(/^\d{2}:\d{2}:\d{2}\s+/, '');
  if (replacePlaceholder && lastBody === `${glyph} ${replacePlaceholder}`) {
    logs.pop();
  } else if (lastBody === body) {
    return logs.slice(-MAX_LOGS);
  }
  logs.push(`${formatLogTime(iso)} ${body}`);
  return logs.slice(-MAX_LOGS);
}

export function createInitialActivity({ engine = '', transport = '', step = '', now = new Date().toISOString() } = {}) {
  const defaultStep =
    step ||
    (engine
      ? transport === 'acp'
        ? `Starting ${engine} (ACP)…`
        : `Starting ${engine}…`
      : 'Starting agent…');
  return {
    phase: 'starting',
    activeStep: defaultStep,
    bullets: [],
    logs: [formatActivityLog('·', defaultStep, now)].filter(Boolean),
    filesChanged: [],
    partialText: '',
    startedAt: now,
    lastEventAt: now,
    eventCount: 1,
    updatedAt: now,
  };
}

export function updateActivityState(
  prev,
  {
    phase = undefined,
    activeStep = undefined,
    waiting = undefined,
    partialText = undefined,
    thoughtText = undefined,
    logGlyph = null,
    logText = null,
    fileChanged = null,
    bullet = null,
    now = new Date().toISOString(),
  } = {},
) {
  const bullets = Array.isArray(prev?.bullets) ? [...prev.bullets] : [];
  if (bullet && bullets[bullets.length - 1] !== bullet) {
    bullets.push(bullet);
  }
  const filesChanged = Array.isArray(prev?.filesChanged) ? [...prev.filesChanged] : [];
  if (fileChanged && !filesChanged.includes(fileChanged)) {
    filesChanged.push(fileChanged);
  }
  const logs =
    logGlyph && logText
      ? appendLog(prev?.logs, logGlyph, logText, now)
      : Array.isArray(prev?.logs)
        ? prev.logs.slice(-MAX_LOGS)
        : [];
  const next = {
    ...(prev && typeof prev === 'object' ? prev : {}),
    phase: phase ?? prev?.phase ?? 'working',
    activeStep: activeStep !== undefined ? activeStep : (prev?.activeStep ?? ''),
    bullets: bullets.slice(-MAX_BULLETS),
    logs,
    filesChanged,
    partialText: partialText !== undefined ? partialText : (prev?.partialText ?? ''),
    startedAt: prev?.startedAt ?? now,
    lastEventAt: now,
    eventCount: (Number(prev?.eventCount) || 0) + 1,
    updatedAt: now,
  };
  if (thoughtText !== undefined) {
    next.thoughtText = thoughtText;
  }
  if (waiting === null) {
    delete next.waiting;
  } else if (typeof waiting === 'string' && waiting.trim()) {
    next.waiting = waiting.trim();
  } else if (phase && phase !== 'waiting') {
    delete next.waiting;
  }
  return next;
}

const EDIT_TOOLS = new Set([
  'edit',
  'multiedit',
  'notebookedit',
  'notebook_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace_editor',
  'str_replace_based_edit_tool',
]);

const WRITE_TOOLS = new Set(['write', 'write_file', 'write_to_file', 'create_file']);
const READ_TOOLS = new Set(['read', 'read_file', 'view', 'view_file']);
const BASH_TOOLS = new Set(['bash', 'run_command', 'shell', 'execute']);
const SEARCH_TOOLS = new Set(['grep', 'ripgrep', 'grep_search', 'search']);
const FIND_TOOLS = new Set(['glob', 'find', 'find_by_name', 'list_dir']);
const WEB_TOOLS = new Set(['webfetch', 'websearch', 'search_web', 'read_url_content']);
const AGENT_TOOLS = new Set(['agent', 'task', 'invoke_subagent']);

function baseName(filePath) {
  const parts = String(filePath).trim().split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : String(filePath).trim();
}

function pickString(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return '';
}

function firstLine(text) {
  if (!text) return '';
  return text.split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}

function formatToolStep(name, input) {
  const key = String(name ?? '').trim().toLowerCase();

  if (EDIT_TOOLS.has(key)) {
    const file = pickString(input, ['file_path', 'path', 'notebook_path', 'target_file', 'TargetFile', 'AbsolutePath']);
    return {
      label: file ? `Editing ${baseName(file)}` : 'Editing file',
      fileChanged: file || null,
    };
  }

  if (WRITE_TOOLS.has(key)) {
    const file = pickString(input, ['file_path', 'path', 'target_file', 'TargetFile', 'AbsolutePath']);
    return {
      label: file ? `Writing ${baseName(file)}` : 'Writing file',
      fileChanged: file || null,
    };
  }

  if (READ_TOOLS.has(key)) {
    const file = pickString(input, ['file_path', 'path', 'target_file', 'TargetFile', 'AbsolutePath']);
    return {
      label: file ? `Reading ${baseName(file)}` : 'Reading file',
      fileChanged: null,
    };
  }

  // Shell tools go by many names, but only they take a command.
  const cmd = firstLine(pickString(input, ['command', 'cmd', 'CommandLine']));
  if (BASH_TOOLS.has(key) || cmd) {
    return {
      label: cmd ? `Running ${truncate(cmd, 60)}` : 'Running command',
      fileChanged: null,
    };
  }

  if (SEARCH_TOOLS.has(key)) {
    const q = firstLine(pickString(input, ['pattern', 'query', 'Query']));
    return {
      label: q ? `Searching ${truncate(q, 50)}` : 'Searching codebase',
      fileChanged: null,
    };
  }

  if (FIND_TOOLS.has(key)) {
    const p = firstLine(pickString(input, ['pattern', 'path', 'Pattern', 'SearchPath']));
    return {
      label: p ? `Finding ${truncate(p, 50)}` : 'Finding files',
      fileChanged: null,
    };
  }

  if (WEB_TOOLS.has(key)) {
    const q = firstLine(pickString(input, ['query', 'url', 'Url']));
    return {
      label: q ? `Fetching ${truncate(q, 50)}` : 'Searching web',
      fileChanged: null,
    };
  }

  if (AGENT_TOOLS.has(key)) {
    const desc = firstLine(pickString(input, ['description', 'Role', 'subagent_type']));
    return {
      label: desc ? `Running ${truncate(desc, 50)}` : 'Running subagent',
      fileChanged: null,
    };
  }

  return {
    label: `Using ${String(name).trim()}`,
    fileChanged: null,
  };
}

function extractToolUses(event) {
  if (!event || typeof event !== 'object') return [];
  if (event.type === 'stream_event' && event.event) {
    return extractToolUses(event.event);
  }
  if (event.event === 'step_update' && event.step_update?.step_type === 'tool') {
    const su = event.step_update;
    if (su.state && su.state !== 'ACTIVE') return [];
    const name = su.tool_name || su.tool_info?.name;
    if (typeof name === 'string' && name.trim() !== '') {
      return [{ type: 'tool_use', name: name.trim(), input: su.tool_info?.parameters ?? {} }];
    }
    return [];
  }
  if (event.type === 'item.started' || event.type === 'item.completed') {
    const item = event.item;
    if (!item || typeof item !== 'object') return [];
    if (event.type === 'item.started' && item.type === 'command_execution') {
      return [{ type: 'tool_use', name: 'shell', input: { command: item.command ?? '' } }];
    }
    if (item.type === 'file_change' && Array.isArray(item.changes) && item.changes.length > 0) {
      return item.changes
        .filter((c) => typeof c?.path === 'string' && c.path.trim() !== '')
        .map((c) => ({
          type: 'tool_use',
          name: c.kind === 'add' ? 'write' : 'edit',
          input: { path: c.path },
        }));
    }
    if (event.type === 'item.started' && item.type === 'mcp_tool_call') {
      const name = item.tool || item.server || 'mcp';
      return [{ type: 'tool_use', name: String(name), input: item.arguments && typeof item.arguments === 'object' ? item.arguments : {} }];
    }
    if (event.type === 'item.started' && item.type === 'web_search') {
      return [{ type: 'tool_use', name: 'websearch', input: { query: item.query ?? '' } }];
    }
    return [];
  }
  if (event.type === 'tool_use' && typeof event.name === 'string' && event.name.trim() !== '') {
    return [event];
  }
  if (
    event.type === 'content_block_start' &&
    event.content_block?.type === 'tool_use' &&
    typeof event.content_block.name === 'string' &&
    event.content_block.name.trim() !== ''
  ) {
    return [event.content_block];
  }
  const content = Array.isArray(event?.message?.content)
    ? event.message.content
    : Array.isArray(event?.content)
      ? event.content
      : null;
  if (!content) return [];
  return content.filter((b) => b?.type === 'tool_use' && typeof b.name === 'string' && b.name.trim() !== '');
}

function summarizeErrorText(raw) {
  const line = firstLine(String(raw ?? ''));
  if (!line) return '';
  const httpMatch = line.match(/HTTP\s+(\d{3})[^:]*(?::\s*([^:]+))?/i);
  if (httpMatch) {
    const code = httpMatch[1];
    const detail = (httpMatch[2] || '').trim();
    return detail ? truncate(`HTTP ${code}: ${detail}`, 70) : `HTTP ${code}`;
  }
  return truncate(line, 70);
}

function extractRetryOrThinking(event) {
  if (!event || typeof event !== 'object') return null;

  if (event.type === 'stream_event' && event.event) {
    const se = event.event;
    if (
      (se.type === 'content_block_start' && se.content_block?.type === 'thinking') ||
      (se.type === 'content_block_delta' && se.delta?.type === 'thinking_delta')
    ) {
      return { kind: 'thinking', label: 'Thinking…' };
    }
    return extractRetryOrThinking(se);
  }

  if (event.type === 'item.started' && event.item?.type === 'reasoning') {
    return { kind: 'thinking', label: 'Thinking…' };
  }

  if (event.type === 'turn.failed') {
    const msg = summarizeErrorText(event.error?.message ?? event.error ?? event.message);
    if (msg) return { kind: 'waiting', label: `Error (${msg})` };
  }

  if (event.type === 'ERROR_MESSAGE' || event.type === 'error') {
    const msg = summarizeErrorText(event.error?.message ?? event.error ?? event.message);
    if (msg) return { kind: 'waiting', label: `Retrying (${msg})…` };
  }

  if (event.type === 'user' && Array.isArray(event.message?.content)) {
    const errBlock = event.message.content.find((b) => b?.type === 'tool_result' && b.is_error);
    if (errBlock) {
      const raw =
        typeof errBlock.content === 'string'
          ? errBlock.content
          : Array.isArray(errBlock.content)
            ? errBlock.content.map((c) => c?.text ?? '').join(' ')
            : '';
      const msg = summarizeErrorText(raw) || 'Tool call failed';
      return { kind: 'tool_error', label: `Tool error: ${msg}` };
    }
  }

  if (event.event === 'step_update' && event.step_update && typeof event.step_update === 'object') {
    const su = event.step_update;
    const rawErr =
      (typeof su.error === 'string' && su.error) ||
      (su.error && typeof su.error === 'object' && su.error.message) ||
      (su.step_type === 'error' && su.message) ||
      (su.state === 'ERROR' && su.message);
    if (rawErr) {
      const msg = summarizeErrorText(rawErr);
      if (msg) return { kind: 'waiting', label: `Retrying (${msg})…` };
    }
    if (
      (su.step_type === 'thinking' || su.step_type === 'planner_response') &&
      (!su.state || su.state === 'ACTIVE') &&
      !su.text_delta
    ) {
      return { kind: 'thinking', label: 'Thinking…' };
    }
  }

  return null;
}

/**
 * Maps a Claude `stream-json` or `agy` `step_update` event containing tool uses,
 * thinking state, or error/retry notices into `{ activeStep, bullets, logs, filesChanged, waiting?, startedAt, lastEventAt, eventCount, updatedAt }`.
 * Returns `null` when the event carries no activity signal.
 */
export function parseActivityEvent(streamJsonEvent, prev = null) {
  const now = new Date().toISOString();
  const toolUses = extractToolUses(streamJsonEvent);
  if (toolUses.length === 0) {
    const signal = extractRetryOrThinking(streamJsonEvent);
    if (!signal) return null;
    const bullets = Array.isArray(prev?.bullets) ? [...prev.bullets] : [];
    const filesChanged = Array.isArray(prev?.filesChanged) ? [...prev.filesChanged] : [];
    const glyph = signal.kind === 'waiting' ? '⏳' : signal.kind === 'tool_error' ? '✕' : '·';
    const logs = appendLog(prev?.logs, glyph, signal.label, now);
    return {
      phase: signal.kind === 'waiting' ? 'waiting' : signal.kind === 'thinking' ? 'thinking' : 'working',
      activeStep: signal.label,
      bullets,
      logs,
      filesChanged,
      ...(signal.kind === 'waiting' ? { waiting: signal.label } : {}),
      startedAt: prev?.startedAt ?? now,
      lastEventAt: now,
      eventCount: (Number(prev?.eventCount) || 0) + 1,
      updatedAt: now,
    };
  }

  const bullets = Array.isArray(prev?.bullets) ? [...prev.bullets] : [];
  const filesChanged = Array.isArray(prev?.filesChanged) ? [...prev.filesChanged] : [];
  let logs = Array.isArray(prev?.logs) ? [...prev.logs] : [];
  let activeStep = typeof prev?.activeStep === 'string' ? prev.activeStep : '';

  for (const tool of toolUses) {
    const { label, fileChanged } = formatToolStep(tool.name, tool.input);
    activeStep = label;
    // A streamed call is announced before its input arrives: the full label replaces that placeholder.
    const placeholder = formatToolStep(tool.name, {}).label;
    if (label !== placeholder && bullets[bullets.length - 1] === placeholder) bullets.pop();
    if (bullets[bullets.length - 1] !== label) {
      bullets.push(label);
    }
    logs = appendLog(logs, '▸', label, now, { replacePlaceholder: label !== placeholder ? placeholder : null });
    if (fileChanged && !filesChanged.includes(fileChanged)) {
      filesChanged.push(fileChanged);
    }
  }

  return {
    phase: 'tool',
    activeStep,
    bullets: bullets.slice(-MAX_BULLETS),
    logs,
    filesChanged,
    startedAt: prev?.startedAt ?? now,
    lastEventAt: now,
    eventCount: (Number(prev?.eventCount) || 0) + 1,
    updatedAt: now,
  };
}

function extractAcpLocations(update) {
  const paths = [];
  if (Array.isArray(update?.locations)) {
    for (const loc of update.locations) {
      const p = typeof loc === 'string' ? loc : loc?.path || loc?.uri || '';
      if (typeof p === 'string' && p.trim()) paths.push(p.trim());
    }
  }
  const rawInput = update?.rawInput;
  if (rawInput && typeof rawInput === 'object') {
    const f = pickString(rawInput, ['file_path', 'path', 'target_file', 'TargetFile', 'AbsolutePath', 'notebook_path']);
    if (f) paths.push(f);
  }
  return paths;
}

function formatAcpToolLabel(update) {
  const rawTitle = typeof update?.title === 'string' ? firstLine(update.title) : '';
  const toolName = typeof update?.name === 'string' ? update.name.trim() : '';
  const rawInput = update?.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null;
  if (toolName && rawInput && (!rawTitle || rawTitle.toLowerCase() === toolName.toLowerCase())) {
    return formatToolStep(toolName, rawInput).label;
  }
  if (rawTitle) return truncate(rawTitle, 72);
  if (toolName) return formatToolStep(toolName, rawInput ?? {}).label;
  return 'Running tool';
}

function isAcpEditKind(update) {
  const kind = String(update?.kind ?? '').trim().toLowerCase();
  if (kind === 'edit' || kind === 'write' || kind === 'delete') return true;
  const name = String(update?.name ?? '').trim().toLowerCase();
  return EDIT_TOOLS.has(name) || WRITE_TOOLS.has(name);
}

/**
 * Maps an ACP `session/update` payload (`agent_message_chunk`, `agent_thought_chunk`,
 * `tool_call`, `tool_call_update`, `plan`, etc.) into an updated sidecar activity snapshot
 * while preserving `startedAt`, `bullets`, `logs`, `filesChanged`, and `partialText`.
 */
export function parseAcpActivityUpdate(update, prev = null, { partialText = undefined, now = new Date().toISOString() } = {}) {
  if (!update || typeof update !== 'object') return null;

  const bullets = Array.isArray(prev?.bullets) ? [...prev.bullets] : [];
  const filesChanged = Array.isArray(prev?.filesChanged) ? [...prev.filesChanged] : [];
  let logs = Array.isArray(prev?.logs) ? [...prev.logs] : [];
  const kind = update.sessionUpdate;

  const base = {
    ...(prev && typeof prev === 'object' ? prev : {}),
    bullets,
    logs,
    filesChanged,
    partialText: partialText !== undefined ? partialText : (prev?.partialText ?? ''),
    startedAt: prev?.startedAt ?? now,
    lastEventAt: now,
    eventCount: (Number(prev?.eventCount) || 0) + 1,
    updatedAt: now,
  };
  delete base.waiting;

  if (kind === 'agent_message_chunk') {
    const nextPartial =
      partialText !== undefined
        ? partialText
        : `${prev?.partialText ?? ''}${typeof update.content?.text === 'string' ? update.content.text : ''}`;
    return {
      ...base,
      phase: 'responding',
      activeStep: nextPartial ? 'Responding…' : (prev?.activeStep || 'Responding…'),
      partialText: nextPartial,
    };
  }

  if (kind === 'agent_thought_chunk') {
    const delta = typeof update.content?.text === 'string' ? update.content.text : '';
    const prevThought = typeof prev?.thoughtText === 'string' ? prev.thoughtText : '';
    const nextThought = `${prevThought}${delta}`.slice(-MAX_THOUGHT_CHARS);
    logs = appendLog(logs, '·', 'Thinking…', now);
    return {
      ...base,
      phase: 'thinking',
      activeStep: 'Thinking…',
      thoughtText: nextThought,
      logs,
    };
  }

  if (kind === 'tool_call') {
    const label = formatAcpToolLabel(update);
    if (bullets[bullets.length - 1] !== label) {
      bullets.push(label);
    }
    if (isAcpEditKind(update)) {
      for (const file of extractAcpLocations(update)) {
        if (!filesChanged.includes(file)) filesChanged.push(file);
      }
    }
    logs = appendLog(logs, '▸', label, now);
    return {
      ...base,
      phase: 'tool',
      activeStep: label,
      bullets: bullets.slice(-MAX_BULLETS),
      logs,
      filesChanged,
    };
  }

  if (kind === 'tool_call_update') {
    const status = String(update.status ?? '').trim().toLowerCase();
    const label = update.title || update.name ? formatAcpToolLabel(update) : (prev?.activeStep || 'Tool');
    if (isAcpEditKind(update)) {
      for (const file of extractAcpLocations(update)) {
        if (!filesChanged.includes(file)) filesChanged.push(file);
      }
    }
    if (status === 'completed' || status === 'done') {
      logs = appendLog(logs, '✓', label, now);
      return {
        ...base,
        phase: 'working',
        activeStep: label,
        bullets: bullets.slice(-MAX_BULLETS),
        logs,
        filesChanged,
      };
    }
    if (status === 'failed' || status === 'error') {
      const rawErr =
        (typeof update.rawOutput?.error === 'string' && update.rawOutput.error) ||
        (typeof update.error === 'string' && update.error) ||
        (Array.isArray(update.content) && typeof update.content[0]?.text === 'string' ? update.content[0].text : '');
      const errSummary = summarizeErrorText(rawErr);
      const failText = errSummary ? `${label}: ${errSummary}` : label;
      logs = appendLog(logs, '✕', failText, now);
      return {
        ...base,
        phase: 'tool',
        activeStep: `Failed: ${label}`,
        bullets: bullets.slice(-MAX_BULLETS),
        logs,
        filesChanged,
      };
    }
    if (update.title && label && bullets[bullets.length - 1] !== label) {
      bullets.push(label);
      logs = appendLog(logs, '▸', label, now);
    }
    return {
      ...base,
      phase: 'tool',
      activeStep: label,
      bullets: bullets.slice(-MAX_BULLETS),
      logs,
      filesChanged,
    };
  }

  if (kind === 'plan' && Array.isArray(update.entries)) {
    const total = update.entries.length;
    const doneCount = update.entries.filter((e) => e?.status === 'completed').length;
    const current =
      update.entries.find((e) => e?.status === 'in_progress') ??
      update.entries.find((e) => e?.status === 'pending') ??
      update.entries[update.entries.length - 1];
    const currentText = current?.content ? truncate(firstLine(current.content), 60) : '';
    const label = currentText
      ? `Plan (${doneCount}/${total}): ${currentText}`
      : `Plan (${doneCount}/${total})`;
    logs = appendLog(logs, '·', label, now);
    return {
      ...base,
      phase: 'planning',
      activeStep: label,
      plan: label,
      logs,
    };
  }

  // Unknown ACP update: still bump lastEventAt/eventCount so the UI knows the agent is alive.
  return base;
}

/**
 * Resolves the sidecar activity JSON path at `<workspace>/.relie-core/activity/<id>.json`.
 */
export function activityPath(workspace, id) {
  if (!workspace || !id) return null;
  const safeId = String(id).replace(/[\\/]/g, '_');
  return join(workspace, '.relie-core', 'activity', `${safeId}.json`);
}

/**
 * Reads the sidecar activity JSON for `id` from `workspace`, or returns `null`.
 */
export function readActivity(workspace, id) {
  const filePath = activityPath(workspace, id);
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Removes the sidecar activity JSON for `id` if present.
 */
export function clearActivity(workspace, id) {
  const filePath = activityPath(workspace, id);
  if (!filePath) return false;
  try {
    rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes the sidecar activity JSON for `id` (or clears it when `activity` is `null`).
 */
export function writeActivity(workspace, id, activity) {
  if (activity == null) {
    return clearActivity(workspace, id);
  }
  const filePath = activityPath(workspace, id);
  if (!filePath) return false;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(activity), 'utf8');
  return true;
}

/**
 * Removes the persisted `backgroundAgents` list from the sidecar activity JSON for `id`,
 * dropping the file entirely when that was its only field. Returns true when it changed anything.
 */
export function clearActivityBackgroundAgents(workspace, id) {
  const filePath = activityPath(workspace, id);
  if (!filePath) return false;
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || !('backgroundAgents' in parsed)) return false;
  delete parsed.backgroundAgents;
  if (Object.keys(parsed).length === 0) {
    rmSync(filePath, { force: true });
  } else {
    writeFileSync(filePath, JSON.stringify(parsed), 'utf8');
  }
  return true;
}
