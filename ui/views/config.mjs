import React, { createElement as h, useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { buildSettingsItems, writeWorkspaceSettings } from '../../src/infra/settings.mjs';
import { listProjectMeta } from '../../src/infra/db/projects.mjs';
import { listNotes } from '../../src/infra/db/notes.mjs';
import { listTasks, updateTask } from '../../src/infra/db/tasks.mjs';
import { BORDERS, THEME } from '../theme.mjs';

export const CONFIG_SECTIONS = Object.freeze([
  'links',
  'projects',
  'notes',
  'reminders',
  'settings',
]);

const SECTION_LABELS = Object.freeze({
  links: 'Links',
  projects: 'Projects',
  notes: 'Notes',
  reminders: 'Reminders',
  settings: 'Settings',
});

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function truncateText(str, max) {
  if (!str) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

/**
 * Loads all five config sections from SQLite and workspace settings.
 */
export function loadConfigData(db, workspace) {
  const linkRows = db
    ? safe(() => db.prepare('SELECT name, path FROM links ORDER BY name COLLATE NOCASE').all(), [])
    : [];
  const itemRows = db
    ? safe(() => db.prepare("SELECT ref, project FROM project_items WHERE kind = 'link'").all(), [])
    : [];
  const linkProjects = new Map(itemRows.map((r) => [String(r.ref).toLowerCase(), r.project]));
  const links = linkRows.map((r) => {
    const project = linkProjects.get(String(r.name).toLowerCase()) ?? null;
    return { name: r.name, path: r.path, project, mapped: Boolean(project) };
  });

  const projects = db ? safe(() => listProjectMeta(db), []) : [];
  const notes = db ? safe(() => listNotes(db), []) : [];
  const tasks = db ? safe(() => listTasks(db, { includeArchived: false, includeDone: true }), []) : [];
  const reminders = tasks.map((t) => ({
    ...t,
    schedule: [t.due, t.dueTime].filter(Boolean).join(' '),
    enabled: !t.doneAt,
  }));
  const settings = safe(() => buildSettingsItems(workspace), []);

  return { links, projects, notes, reminders, settings };
}

function formatRowLabel(section, item) {
  if (!item || typeof item !== 'object') return String(item ?? '');
  switch (section) {
    case 'links': {
      const name = item.name ? `@${String(item.name).replace(/^@/, '')}` : '(unnamed)';
      const project = item.project ? ` [${item.project}]` : '';
      return `${name}${project}`;
    }
    case 'projects': {
      const name = item.name ?? '(unnamed)';
      const cat = item.category ? ` (${item.category})` : '';
      const arch = item.archived ? ' [archived]' : '';
      return `${name}${cat}${arch}`;
    }
    case 'notes': {
      const firstLine = String(item.text ?? item.title ?? '').split(/\r?\n/)[0].trim();
      return firstLine || '(empty note)';
    }
    case 'reminders': {
      const check = item.enabled !== false ? '[x]' : '[ ]';
      const label = item.title ?? item.text ?? '(untitled)';
      const when = item.schedule ? ` (${item.schedule})` : '';
      return `${check} ${label}${when}`;
    }
    case 'settings': {
      const label = item.label ?? item.key ?? '(setting)';
      const val =
        item.kind === 'enum' && item.value === ''
          ? `inherit (${item.effective || 'auto'})`
          : item.value === '' || item.value == null
            ? '(CLI default)'
            : String(item.value);
      return `${label}: ${val}`;
    }
    default:
      return String(item.name ?? item.title ?? '');
  }
}

function SectionTabs({ section, data }) {
  return h(
    Box,
    { ...BORDERS.panel, paddingX: 1, gap: 1 },
    CONFIG_SECTIONS.map((sec, idx) => {
      const active = sec === section;
      const count = Array.isArray(data[sec]) ? data[sec].length : 0;
      return h(
        Text,
        {
          key: sec,
          bold: active,
          color: active ? THEME.activeText : THEME.textMuted,
          backgroundColor: active ? THEME.activeFill : undefined,
        },
        ` ${idx + 1}:${SECTION_LABELS[sec]} (${count}) `,
      );
    }),
  );
}

function SectionDetail({ section, item }) {
  if (!item) {
    return h(Text, { color: THEME.textDim }, `No ${section} item selected.`);
  }

  switch (section) {
    case 'links':
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(Text, { bold: true, color: THEME.accent }, `@${String(item.name ?? '').replace(/^@/, '')}`),
        h(Text, { color: THEME.text, wrap: 'wrap' }, `Path: ${item.path || '(none)'}`),
        h(Text, { color: item.project ? THEME.accent : THEME.textDim }, `Project: ${item.project || '(unmapped)'}`),
      );
    case 'projects':
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(
          Box,
          { gap: 1 },
          h(Text, { bold: true, color: THEME.accent }, item.name ?? '(unnamed)'),
          item.archived ? h(Text, { color: THEME.warning }, '[archived]') : null,
        ),
        h(Text, { color: THEME.text }, `Category: ${item.category || 'Uncategorized'}`),
        Array.isArray(item.tools) && item.tools.length > 0
          ? h(Text, { color: THEME.textDim, wrap: 'wrap' }, `Tools: ${item.tools.join(', ')}`)
          : null,
        item.updatedAt ? h(Text, { color: THEME.textDim }, `Updated: ${item.updatedAt}`) : null,
      );
    case 'notes':
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(Text, { bold: true, color: THEME.accent }, `Note #${item.id}`),
        h(Text, { color: THEME.text, wrap: 'wrap' }, item.text || '(empty)'),
        item.updatedAt ? h(Text, { color: THEME.textDim }, `Updated: ${item.updatedAt}`) : null,
      );
    case 'reminders':
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(
          Box,
          { gap: 1 },
          h(Text, { bold: true, color: THEME.accent }, `#${item.id}`),
          h(Text, { color: item.enabled ? THEME.success : THEME.textDim }, item.enabled ? '[open]' : '[done]'),
          item.project ? h(Text, { color: THEME.accent }, `@${item.project}`) : null,
        ),
        h(Text, { bold: true, color: THEME.text, wrap: 'wrap' }, item.title || '(untitled)'),
        item.schedule ? h(Text, { color: THEME.text }, `Schedule: ${item.schedule}`) : null,
        h(Text, { color: THEME.textDim }, `Priority: P${item.priority ?? 2}`),
      );
    case 'settings':
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(Text, { bold: true, color: THEME.accent }, item.label ?? item.key),
        h(Text, { color: THEME.textDim }, `Key: ${item.key}`),
        h(
          Text,
          { color: THEME.text },
          `Value: ${
            item.kind === 'enum' && item.value === ''
              ? `inherit (${item.effective || 'auto'})`
              : item.value || '(CLI default)'
          }`,
        ),
        Array.isArray(item.options)
          ? h(
              Text,
              { color: THEME.textDim, wrap: 'wrap' },
              `Options: ${item.options.map((o) => (o === '' ? 'inherit' : o)).join(' | ')}`,
            )
          : null,
        item.hint ? h(Text, { color: THEME.textDim, wrap: 'wrap' }, item.hint) : null,
      );
    default:
      return null;
  }
}

/**
 * Ink ConfigView component with h/l section switching across links, projects,
 * notes, reminders, and workspace settings.
 */
export function ConfigView({ db, workspace, onRefresh, width = 96, height = 24 }) {
  const [section, setSection] = useState(CONFIG_SECTIONS[0]);
  const [cursors, setCursors] = useState({
    links: 0,
    projects: 0,
    notes: 0,
    reminders: 0,
    settings: 0,
  });
  const [data, setData] = useState(() => loadConfigData(db, workspace));
  const [statusMessage, setStatusMessage] = useState('');

  const reload = useCallback(() => {
    setData(loadConfigData(db, workspace));
    if (typeof onRefresh === 'function') onRefresh();
  }, [db, workspace, onRefresh]);

  useEffect(() => {
    setData(loadConfigData(db, workspace));
  }, [db, workspace]);

  const items = useMemo(() => (Array.isArray(data[section]) ? data[section] : []), [data, section]);
  const currentIdx = items.length === 0 ? 0 : Math.min(cursors[section] ?? 0, items.length - 1);
  const currentItem = items[currentIdx] ?? null;

  useInput((input, key) => {
    if (key.ctrl || key.meta) return;

    const secIdx = CONFIG_SECTIONS.indexOf(section);
    if (input === 'h' || key.leftArrow || (key.tab && key.shift)) {
      const prevSec = CONFIG_SECTIONS[(secIdx - 1 + CONFIG_SECTIONS.length) % CONFIG_SECTIONS.length];
      setSection(prevSec);
      setStatusMessage('');
      return;
    }
    if (input === 'l' || key.rightArrow || key.tab) {
      const nextSec = CONFIG_SECTIONS[(secIdx + 1) % CONFIG_SECTIONS.length];
      setSection(nextSec);
      setStatusMessage('');
      return;
    }
    if (/^[1-5]$/.test(input)) {
      setSection(CONFIG_SECTIONS[Number(input) - 1]);
      setStatusMessage('');
      return;
    }
    if (input === 'j' || key.downArrow) {
      setCursors((prev) => ({
        ...prev,
        [section]: items.length === 0 ? 0 : Math.min(items.length - 1, (prev[section] ?? 0) + 1),
      }));
      return;
    }
    if (input === 'k' || key.upArrow) {
      setCursors((prev) => ({
        ...prev,
        [section]: Math.max(0, (prev[section] ?? 0) - 1),
      }));
      return;
    }
    if (input === 'r') {
      reload();
      setStatusMessage('Refreshed');
      return;
    }

    if ((input === ' ' || key.return) && currentItem) {
      if (section === 'reminders' && db) {
        const nextDone = Boolean(currentItem.enabled);
        updateTask(db, currentItem.id, { done: nextDone });
        setStatusMessage(nextDone ? `Completed #${currentItem.id}` : `Reopened #${currentItem.id}`);
        reload();
        return;
      }
      if (section === 'settings' && currentItem.kind === 'enum' && Array.isArray(currentItem.options) && workspace) {
        const options = currentItem.options;
        const idx = options.indexOf(currentItem.value);
        const nextVal = options[(idx + 1) % options.length];
        const patch = { [currentItem.key]: nextVal };
        if (currentItem.key === 'agyPermissionMode' && nextVal !== 'bypassPermissions') {
          patch.agyDangerouslySkipPermissions = false;
        }
        writeWorkspaceSettings(workspace, patch);
        setStatusMessage(`${currentItem.label}: ${nextVal === '' ? 'inherit' : nextVal}`);
        reload();
      }
    }
  });

  const bodyHeight = Math.max(6, height - 5);
  const leftWidth = Math.max(28, Math.floor(width * 0.45));
  const rightWidth = Math.max(28, width - leftWidth);
  const visibleCount = Math.max(3, bodyHeight - 2);
  const start = Math.max(0, Math.min(currentIdx - Math.floor(visibleCount / 2), items.length - visibleCount));
  const slice = items.slice(start, start + visibleCount);

  return h(
    Box,
    { flexDirection: 'column', width, height },
    h(SectionTabs, { section, data }),
    h(
      Box,
      { flexDirection: 'row', height: bodyHeight },
      h(
        Box,
        {
          flexDirection: 'column',
          width: leftWidth,
          height: bodyHeight,
          ...BORDERS.panel,
          paddingX: 1,
        },
        items.length === 0
          ? h(Text, { color: THEME.textDim }, `(no ${section} configured)`)
          : slice.map((item, idx) => {
              const actualIdx = start + idx;
              const isSelected = actualIdx === currentIdx;
              const label = formatRowLabel(section, item);
              return h(
                Text,
                {
                  key: item.id ?? item.key ?? item.name ?? actualIdx,
                  bold: isSelected,
                  color: isSelected ? THEME.activeText : THEME.text,
                  backgroundColor: isSelected ? THEME.activeFill : undefined,
                  wrap: 'truncate-end',
                },
                h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
                truncateText(label, leftWidth - 6),
              );
            }),
      ),
      h(
        Box,
        {
          flexDirection: 'column',
          width: rightWidth,
          height: bodyHeight,
          ...BORDERS.panel,
          paddingX: 1,
        },
        h(SectionDetail, { section, item: currentItem }),
      ),
    ),
    h(
      Box,
      { paddingX: 1, justifyContent: 'space-between' },
      h(
        Text,
        { color: THEME.textDim },
        section === 'settings' || section === 'reminders'
          ? 'h/l or 1-5: section · j/k: move · Space/Enter: toggle · r: refresh'
          : 'h/l or 1-5: section · j/k: move · r: refresh',
      ),
      statusMessage ? h(Text, { color: THEME.success }, truncateText(statusMessage, 36)) : null,
    ),
  );
}
