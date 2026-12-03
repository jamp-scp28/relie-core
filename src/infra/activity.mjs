import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_BULLETS = 20;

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

  if (event.type === 'ERROR_MESSAGE' || event.type === 'error') {
    const msg = summarizeErrorText(event.error?.message ?? event.error ?? event.message);
    if (msg) return { kind: 'waiting', label: `Retrying (${msg})…` };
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
 * thinking state, or error/retry notices into `{ activeStep, bullets, filesChanged, waiting?, updatedAt }`.
 * Returns `null` when the event carries no activity signal.
 */
export function parseActivityEvent(streamJsonEvent, prev = null) {
  const toolUses = extractToolUses(streamJsonEvent);
  if (toolUses.length === 0) {
    const signal = extractRetryOrThinking(streamJsonEvent);
    if (!signal) return null;
    const bullets = Array.isArray(prev?.bullets) ? [...prev.bullets] : [];
    const filesChanged = Array.isArray(prev?.filesChanged) ? [...prev.filesChanged] : [];
    return {
      activeStep: signal.label,
      bullets,
      filesChanged,
      ...(signal.kind === 'waiting' ? { waiting: signal.label } : {}),
      updatedAt: new Date().toISOString(),
    };
  }

  const bullets = Array.isArray(prev?.bullets) ? [...prev.bullets] : [];
  const filesChanged = Array.isArray(prev?.filesChanged) ? [...prev.filesChanged] : [];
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
    if (fileChanged && !filesChanged.includes(fileChanged)) {
      filesChanged.push(fileChanged);
    }
  }

  return {
    activeStep,
    bullets: bullets.slice(-MAX_BULLETS),
    filesChanged,
    updatedAt: new Date().toISOString(),
  };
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
