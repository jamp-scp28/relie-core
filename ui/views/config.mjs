import React, { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { listBatchPlans } from '../../src/app/batch-draft.mjs';
import { startRetro } from '../../src/app/retro.mjs';
import { buildSettingsItems, readRetroSettings, writeWorkspaceSettings } from '../../src/infra/settings.mjs';
import { ensureLoopsSchema, listLoopTemplates } from '../../src/infra/db/loops.mjs';
import { ensureMemoriesSchema } from '../../src/infra/db/memories.mjs';
import { listNotes } from '../../src/infra/db/notes.mjs';
import {
  ensurePlaybookSchema,
  listEntries,
  migratePostmortemsToPlaybook,
} from '../../src/infra/db/playbook.mjs';
import { listProjectMeta } from '../../src/infra/db/projects.mjs';
import { listTasks, updateTask } from '../../src/infra/db/tasks.mjs';
import { BORDERS, THEME } from '../theme.mjs';
import {
  deleteItem,
  fieldsFor,
  listRevisions,
  restoreRevision,
  retireItem,
  saveItem,
} from '../config-actions.mjs';
import { useTextField } from '../text-field.mjs';

export const CONFIG_SECTIONS = Object.freeze([
  'links',
  'projects',
  'notes',
  'reminders',
  'settings',
  'loops',
  'playbook',
  'memories',
  'plans',
]);

const SECTION_LABELS = Object.freeze({
  links: 'Links',
  projects: 'Projects',
  notes: 'Notes',
  reminders: 'Reminders',
  settings: 'Settings',
  loops: 'Loops',
  playbook: 'Playbook',
  memories: 'Memories',
  plans: 'Plans',
});

const SINGULAR_LABELS = Object.freeze({
  links: 'Link',
  projects: 'Project',
  notes: 'Note',
  reminders: 'Reminder',
  settings: 'Setting',
  loops: 'Loop',
  playbook: 'Playbook entry',
  memories: 'Memory',
  plans: 'Plan',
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

function loadAllMemories(db) {
  if (!db) return [];
  return safe(() => {
    ensureMemoriesSchema(db);
    return db
      .prepare(
        'SELECT id, key, content, kind, project, repo, source_session, created_at, updated_at FROM memories ORDER BY updated_at DESC, id DESC',
      )
      .all()
      .map((row) => ({
        id: Number(row.id),
        key: row.key,
        content: row.content,
        kind: row.kind,
        project: row.project ?? null,
        repo: row.repo ?? null,
        sourceSession: row.source_session ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }, []);
}

/**
 * Loads all config sections from SQLite and workspace settings.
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
  const loops = db
    ? safe(
        () => {
          ensureLoopsSchema(db);
          return listLoopTemplates(db);
        },
        safe(() => listLoopTemplates(db), []),
      )
    : [];
  const playbook = db
    ? safe(
        () => {
          ensurePlaybookSchema(db);
          migratePostmortemsToPlaybook(db);
          return listEntries(db);
        },
        safe(() => listEntries(db), []),
      )
    : [];
  const memories = loadAllMemories(db);
  const plans = db ? safe(() => listBatchPlans(db), []) : [];

  return { links, projects, notes, reminders, settings, loops, playbook, memories, plans };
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
        item.kind === 'secret'
          ? item.value
            ? String(item.value)
            : '(not set)'
          : item.kind === 'enum' && item.value === ''
            ? `inherit (${item.effective || 'auto'})`
            : item.value === '' || item.value == null
              ? '(CLI default)'
              : String(item.value);
      return `${label}: ${val}`;
    }
    case 'loops': {
      const name = item.name ?? '(unnamed)';
      const count = Array.isArray(item.steps) ? item.steps.length : 0;
      const rev = item.revision != null ? ` r${item.revision}` : '';
      return `${name} (${count} steps${rev})`;
    }
    case 'playbook': {
      const kind = item.kind ?? 'rule';
      const status = item.status ?? 'active';
      const title = item.title ?? '(untitled)';
      return `[${kind}/${status}] ${title}`;
    }
    case 'memories': {
      const scope = item.repo
        ? `repo:${item.repo}`
        : item.project
          ? `project:${item.project}`
          : 'global';
      return `(${scope}) ${item.key ?? '(unnamed)'}`;
    }
    case 'plans': {
      const title = item.title ?? '(untitled)';
      const count = Array.isArray(item.tasks) ? item.tasks.length : 0;
      return `${title} (${count} tasks)`;
    }
    default:
      return String(item.name ?? item.title ?? '');
  }
}

function SectionTabs({ section, data }) {
  return h(
    Box,
    { ...BORDERS.panel, paddingX: 1, gap: 1, flexWrap: 'wrap' },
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
        ` ${SECTION_LABELS[sec]} (${count}) `,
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
    case 'loops': {
      const steps = Array.isArray(item.steps) ? item.steps : [];
      const hardStops = Array.isArray(item.hardStops) ? item.hardStops : [];
      const formatStep = (step, idx) => {
        if (typeof step === 'string') return `${idx + 1}. ${step}`;
        if (step && typeof step === 'object') {
          const head = step.id ? `${step.id}: ` : '';
          const body = step.prompt ?? JSON.stringify(step);
          return `${idx + 1}. ${head}${body}`;
        }
        return `${idx + 1}. ${String(step)}`;
      };
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(Text, { bold: true, color: THEME.accent }, `#${item.id} ${item.name ?? '(unnamed)'}`),
        item.description ? h(Text, { color: THEME.text, wrap: 'wrap' }, item.description) : null,
        h(
          Box,
          { flexDirection: 'column' },
          h(Text, { color: THEME.textMuted }, `Steps (${steps.length}):`),
          steps.length > 0
            ? steps.map((s, idx) =>
                h(Text, { key: idx, color: THEME.text, wrap: 'wrap' }, `  ${formatStep(s, idx)}`),
              )
            : h(Text, { color: THEME.textDim }, '  (none)'),
        ),
        item.doneWhen ? h(Text, { color: THEME.text, wrap: 'wrap' }, `Done when: ${item.doneWhen}`) : null,
        item.hardStops?.length > 0
          ? h(Text, { color: THEME.warning, wrap: 'wrap' }, `Hard stops: ${hardStops.join(', ')}`)
          : null,
        h(Text, { color: THEME.textDim }, `Revision: r${item.revision ?? 1}`),
        item.updatedAt ? h(Text, { color: THEME.textDim }, `Updated: ${item.updatedAt}`) : null,
      );
    }
    case 'playbook': {
      const statusColor = item.status === 'retired' ? THEME.textDim : THEME.success;
      const scopeParts = [];
      if (item.project) scopeParts.push(`Project: ${item.project}`);
      if (item.repo) scopeParts.push(`Repo: ${item.repo}`);
      if (item.stepKey) scopeParts.push(`Step: ${item.stepKey}`);
      if (item.goalId != null) scopeParts.push(`Goal: #${item.goalId}`);
      if (item.loopId != null) scopeParts.push(`Loop: #${item.loopId}`);
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(
          Box,
          { gap: 1 },
          h(Text, { bold: true, color: THEME.accent }, `#${item.id}`),
          h(Text, { color: statusColor }, `[${item.kind ?? 'rule'}/${item.status ?? 'active'}]`),
        ),
        h(Text, { bold: true, color: THEME.text, wrap: 'wrap' }, item.title ?? '(untitled)'),
        scopeParts.length > 0 ? h(Text, { color: THEME.textDim }, scopeParts.join(' · ')) : null,
        item.body ? h(Text, { color: THEME.text, wrap: 'wrap' }, item.body) : null,
        item.retiredReason
          ? h(Text, { color: THEME.warning, wrap: 'wrap' }, `Retired: ${item.retiredReason}`)
          : null,
        item.updatedAt ? h(Text, { color: THEME.textDim }, `Updated: ${item.updatedAt}`) : null,
      );
    }
    case 'memories': {
      const scope = item.repo
        ? `repo:${item.repo}`
        : item.project
          ? `project:${item.project}`
          : 'global';
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(Text, { bold: true, color: THEME.accent }, `#${item.id} ${item.key ?? '(unnamed)'}`),
        h(Text, { color: THEME.textDim }, `Kind: ${item.kind || 'memory'} · Scope: ${scope}`),
        h(Text, { color: THEME.text, wrap: 'wrap' }, item.content || '(empty)'),
        item.updatedAt ? h(Text, { color: THEME.textDim }, `Updated: ${item.updatedAt}`) : null,
      );
    }
    case 'plans': {
      const tasks = Array.isArray(item.tasks) ? item.tasks : [];
      const metaParts = [`Session: ${item.sessionId || '(unknown)'}`];
      if (item.goalId != null) metaParts.push(`Goal: #${item.goalId}`);
      if (item.project) metaParts.push(`Project: ${item.project}`);
      return h(
        Box,
        { flexDirection: 'column', gap: 1 },
        h(
          Box,
          { gap: 1 },
          h(Text, { bold: true, color: THEME.accent }, item.title ?? '(untitled)'),
          h(Text, { color: THEME.textDim }, '[read-only]'),
        ),
        h(Text, { color: THEME.textDim }, metaParts.join(' · ')),
        h(
          Box,
          { flexDirection: 'column' },
          h(Text, { color: THEME.textMuted }, `Tasks (${tasks.length}):`),
          tasks.length > 0
            ? tasks.map((t, idx) =>
                h(
                  Text,
                  { key: t.id ?? idx, color: THEME.text, wrap: 'truncate-end' },
                  `  Wave ${t.wave ?? 1}: ${t.title ?? '(untitled)'}`,
                ),
              )
            : h(Text, { color: THEME.textDim }, '  (none)'),
        ),
      );
    }
    default:
      return null;
  }
}

function FormPane({ form, formError, textField, width }) {
  const titleAction = form.mode === 'add' ? 'Add' : 'Edit';
  const singular = SINGULAR_LABELS[form.section] ?? SECTION_LABELS[form.section].replace(/s$/, '');
  const maxRows = form.section === 'notes' ? 4 : 1;
  const innerWidth = Math.max(12, width - 4);

  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(Text, { bold: true, color: THEME.accent }, `${titleAction} ${singular}`),
    ...form.fields.map((field, idx) => {
      const active = idx === form.fieldIndex;
      const labelColor = active ? THEME.accent : THEME.textMuted;
      if (active) {
        const renderedLines = textField.lines(true, maxRows);
        return h(
          Box,
          { key: field.key, flexDirection: 'column' },
          h(Text, { bold: true, color: labelColor }, `▸ ${field.label}:`),
          ...renderedLines.map((line, lineIdx) =>
            h(Text, { key: lineIdx, color: THEME.text, wrap: 'truncate-end' }, line),
          ),
        );
      }
      return h(
        Box,
        { key: field.key, flexDirection: 'column' },
        h(Text, { color: labelColor }, `  ${field.label}:`),
        h(
          Text,
          { color: THEME.textDim, wrap: 'truncate-end' },
          `  ${truncateText(form.values[field.key] || '(empty)', innerWidth - 2)}`,
        ),
      );
    }),
    formError ? h(Text, { color: THEME.error, wrap: 'wrap' }, formError) : null,
    h(
      Text,
      { color: THEME.textDim, wrap: 'truncate-end' },
      form.fields.length > 1 ? 'Tab/↑↓: field · Enter: save · Esc: cancel' : 'Enter: save · Esc: cancel',
    ),
  );
}

function ConfirmDeletePane({ section, item }) {
  const singular = SINGULAR_LABELS[section] ?? SECTION_LABELS[section].replace(/s$/, '');
  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(Text, { bold: true, color: THEME.warning }, `Delete ${singular}?`),
    h(Text, { color: THEME.text, wrap: 'wrap' }, formatRowLabel(section, item)),
    h(Text, { color: THEME.textDim }, 'Press y to confirm, n or Esc to cancel.'),
  );
}

function RevisionsPane({ revisionsState, width }) {
  const { loop, revisions, cursor } = revisionsState;
  const innerWidth = Math.max(16, width - 4);
  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(
      Text,
      { bold: true, color: THEME.accent },
      `Revisions for ${loop.name ?? `#${loop.id}`} (current r${loop.revision ?? 1})`,
    ),
    revisions.length === 0
      ? h(Text, { color: THEME.textDim }, '(no revisions recorded)')
      : revisions.map((rev, idx) => {
          const selected = idx === cursor;
          const stepCount = Array.isArray(rev.steps) ? rev.steps.length : 0;
          const summary = rev.summary ? ` · ${rev.summary}` : '';
          const line = `r${rev.revision} [${rev.origin}] ${stepCount} steps${summary}`;
          return h(
            Text,
            {
              key: rev.id ?? rev.revision,
              bold: selected,
              color: selected ? THEME.activeText : THEME.text,
              backgroundColor: selected ? THEME.activeFill : undefined,
              wrap: 'truncate-end',
            },
            selected ? '▸ ' : '  ',
            truncateText(line, innerWidth - 2),
          );
        }),
    h(Text, { color: THEME.textDim }, 'j/k: select · Enter: restore · Esc: back'),
  );
}

/**
 * Ink ConfigView component with h/l section switching and CRUD forms across
 * links, projects, notes, reminders, settings, loops, playbook, memories, and plans.
 */
export function ConfigView({
  db,
  workspace,
  api = null,
  onRefresh,
  onInputCapture,
  onRunRetro = null,
  width = 96,
  height = 24,
}) {
  const [section, setSection] = useState(CONFIG_SECTIONS[0]);
  const [cursors, setCursors] = useState({
    links: 0,
    projects: 0,
    notes: 0,
    reminders: 0,
    settings: 0,
    loops: 0,
    playbook: 0,
    memories: 0,
    plans: 0,
  });
  const [data, setData] = useState(() => loadConfigData(db, workspace));
  const [statusMessage, setStatusMessage] = useState('');
  const [form, setForm] = useState(null);
  const [formError, setFormError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [revisionsState, setRevisionsState] = useState(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(() => {
    setData(loadConfigData(db, workspace));
    if (typeof onRefresh === 'function') onRefresh();
  }, [db, workspace, onRefresh]);

  useEffect(() => {
    setData(loadConfigData(db, workspace));
  }, [db, workspace]);

  useEffect(() => {
    onInputCapture?.(Boolean(form || confirmDelete || revisionsState));
    return () => onInputCapture?.(false);
  }, [form, confirmDelete, revisionsState, onInputCapture]);

  const items = useMemo(() => (Array.isArray(data[section]) ? data[section] : []), [data, section]);
  const currentIdx = items.length === 0 ? 0 : Math.min(cursors[section] ?? 0, items.length - 1);
  const currentItem = items[currentIdx] ?? null;

  const bodyHeight = Math.max(6, height - 5);
  const leftWidth = Math.max(26, Math.floor(width * 0.3));
  const rightWidth = Math.max(1, width - leftWidth);
  const fieldWidth = Math.max(16, rightWidth - 4);
  const textField = useTextField(fieldWidth, { singleLine: (form?.section ?? section) !== 'notes' });

  const openForm = (mode, targetSection, targetItem) => {
    try {
      const fields = fieldsFor(targetSection, targetItem);
      const values = Object.fromEntries(fields.map((f) => [f.key, f.value]));
      setForm({ mode, section: targetSection, item: targetItem, fields, fieldIndex: 0, values });
      setFormError('');
      setStatusMessage('');
      textField.setText(fields[0]?.value ?? '');
    } catch (err) {
      setStatusMessage(err?.message || String(err));
    }
  };

  const moveField = (delta) => {
    setForm((prev) => {
      if (!prev || prev.fields.length === 0) return prev;
      const curField = prev.fields[prev.fieldIndex];
      const nextValues = { ...prev.values, [curField.key]: textField.text };
      const nextIdx = (prev.fieldIndex + delta + prev.fields.length) % prev.fields.length;
      textField.setText(nextValues[prev.fields[nextIdx].key] ?? '');
      return { ...prev, fieldIndex: nextIdx, values: nextValues };
    });
  };

  const submitForm = () => {
    if (!form) return;
    const curField = form.fields[form.fieldIndex];
    const nextValues = { ...form.values, [curField.key]: textField.text };
    try {
      saveItem({ db, workspace }, form.section, form.item, nextValues);
      setForm(null);
      setFormError('');
      const singular = SINGULAR_LABELS[form.section] ?? form.section.replace(/s$/, '');
      setStatusMessage(`${form.mode === 'add' ? 'Added' : 'Saved'} ${singular.toLowerCase()}`);
      reload();
    } catch (err) {
      setForm((prev) => (prev ? { ...prev, values: nextValues } : prev));
      setFormError(err?.message || String(err));
    }
  };

  const triggerRetro = async (targetSection, targetItem) => {
    if (!targetItem) return;
    const target =
      targetSection === 'loops' ? { loopId: targetItem.id } : { project: targetItem.name };
    const retroSettings = readRetroSettings(workspace);
    try {
      let retro;
      if (typeof onRunRetro === 'function') {
        retro = await onRunRetro({ section: targetSection, item: targetItem, target, retroSettings });
      } else {
        if (!api || typeof api.createSession !== 'function') {
          setStatusMessage('Retro requires an active API runner');
          return;
        }
        retro = await startRetro({
          db,
          api,
          target,
          limit: retroSettings.retroGoals,
          maxSessions: retroSettings.retroMaxSessions,
          maxChars: retroSettings.retroMaxChars,
          includeRelated: retroSettings.retroIncludeRelated,
          workspace,
        });
      }
      if (!mountedRef.current) return;
      const idLabel = retro?.id != null ? ` #${retro.id}` : '';
      setStatusMessage(`Started retro${idLabel}`);
      reload();
    } catch (err) {
      if (!mountedRef.current) return;
      setStatusMessage(err?.message || String(err));
    }
  };

  useInput((input, key) => {
    if (revisionsState) {
      if (key.escape || input === 'q' || input === 'n' || input === 'N') {
        setRevisionsState(null);
        setStatusMessage('Cancelled');
        return;
      }
      const list = revisionsState.revisions;
      if (input === 'j' || key.downArrow) {
        setRevisionsState((prev) =>
          prev && prev.revisions.length > 0
            ? { ...prev, cursor: Math.min(prev.revisions.length - 1, prev.cursor + 1) }
            : prev,
        );
        return;
      }
      if (input === 'k' || key.upArrow) {
        setRevisionsState((prev) =>
          prev ? { ...prev, cursor: Math.max(0, prev.cursor - 1) } : prev,
        );
        return;
      }
      if ((key.return || input === ' ' || input === 'y' || input === 'Y') && list.length > 0) {
        const rev = list[revisionsState.cursor];
        if (!rev) return;
        try {
          const restored = restoreRevision({ db, workspace }, revisionsState.loop, rev.revision);
          setStatusMessage(
            `Restored ${restored.name} to r${rev.revision} (now r${restored.revision})`,
          );
          setRevisionsState(null);
          reload();
        } catch (err) {
          setStatusMessage(err?.message || String(err));
        }
        return;
      }
      return;
    }

    if (confirmDelete) {
      if (key.escape || input === 'n' || input === 'N') {
        setConfirmDelete(null);
        setStatusMessage('Cancelled');
        return;
      }
      if (input === 'y' || input === 'Y') {
        try {
          deleteItem({ db, workspace }, confirmDelete.section, confirmDelete.item);
          const singular =
            SINGULAR_LABELS[confirmDelete.section] ?? confirmDelete.section.replace(/s$/, '');
          setStatusMessage(`Deleted ${singular.toLowerCase()}`);
          reload();
        } catch (err) {
          setStatusMessage(err?.message || String(err));
        } finally {
          setConfirmDelete(null);
        }
        return;
      }
      return;
    }

    if (form) {
      if (key.escape) {
        setForm(null);
        setFormError('');
        setStatusMessage('Cancelled');
        return;
      }
      if (key.tab) {
        if (form.fields.length > 1) moveField(key.shift ? -1 : 1);
        return;
      }
      if (key.return) {
        submitForm();
        return;
      }
      if (textField.handleKey(input, key)) {
        return;
      }
      if (key.downArrow && form.fields.length > 1) {
        moveField(1);
        return;
      }
      if (key.upArrow && form.fields.length > 1) {
        moveField(-1);
        return;
      }
      if (
        !key.ctrl &&
        !key.meta &&
        !key.backspace &&
        !key.delete &&
        !key.leftArrow &&
        !key.rightArrow &&
        !key.upArrow &&
        !key.downArrow &&
        !key.tab &&
        !key.return &&
        !key.escape &&
        input
      ) {
        textField.insert(input);
      }
      return;
    }

    if (key.ctrl || key.meta) return;

    const secIdx = CONFIG_SECTIONS.indexOf(section);
    if (input === 'h' || key.leftArrow) {
      const prevSec = CONFIG_SECTIONS[(secIdx - 1 + CONFIG_SECTIONS.length) % CONFIG_SECTIONS.length];
      setSection(prevSec);
      setStatusMessage('');
      return;
    }
    if (input === 'l' || key.rightArrow) {
      const nextSec = CONFIG_SECTIONS[(secIdx + 1) % CONFIG_SECTIONS.length];
      setSection(nextSec);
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
    if (input === 'a') {
      if (section === 'settings') {
        setStatusMessage('Settings are edit-only');
        return;
      }
      if (section === 'plans') {
        setStatusMessage('Plans are read-only');
        return;
      }
      openForm('add', section, null);
      return;
    }
    if (input === 'e') {
      if (section === 'plans') {
        setStatusMessage('Plans are read-only');
        return;
      }
      if (!currentItem) return;
      openForm('edit', section, currentItem);
      return;
    }
    if (input === 'v' || input === 'x') {
      if (section === 'playbook' && currentItem) {
        try {
          retireItem({ db, workspace }, 'playbook', currentItem);
          setStatusMessage(`Retired #${currentItem.id}`);
          reload();
        } catch (err) {
          setStatusMessage(err?.message || String(err));
        }
        return;
      }
      if (section === 'loops' && currentItem) {
        try {
          const revisions = listRevisions({ db, workspace }, currentItem);
          setRevisionsState({ loop: currentItem, revisions, cursor: 0 });
          setStatusMessage('');
        } catch (err) {
          setStatusMessage(err?.message || String(err));
        }
      }
      return;
    }
    if (input === 'R' && (section === 'loops' || section === 'projects') && currentItem) {
      void triggerRetro(section, currentItem);
      return;
    }
    if (input === 'd') {
      if (section === 'settings') {
        setStatusMessage('Settings cannot be deleted');
        return;
      }
      if (section === 'plans') {
        setStatusMessage('Plans are read-only');
        return;
      }
      if (!currentItem) return;
      setConfirmDelete({ section, item: currentItem });
      setStatusMessage('');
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

  const visibleCount = Math.max(3, bodyHeight - 2);
  const start = Math.max(0, Math.min(currentIdx - Math.floor(visibleCount / 2), items.length - visibleCount));
  const slice = items.slice(start, start + visibleCount);
  const rightFocused = Boolean(form || confirmDelete || revisionsState);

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
          ...(rightFocused ? BORDERS.focused : BORDERS.panel),
          paddingX: 1,
        },
        form
          ? h(FormPane, { form, formError, textField, width: rightWidth })
          : confirmDelete
            ? h(ConfirmDeletePane, { section: confirmDelete.section, item: confirmDelete.item })
            : revisionsState
              ? h(RevisionsPane, { revisionsState, width: rightWidth })
              : h(SectionDetail, { section, item: currentItem }),
      ),
    ),
    h(
      Box,
      { paddingX: 1, justifyContent: 'space-between' },
      h(
        Text,
        { color: THEME.textDim },
        section === 'settings'
          ? 'h/l: section · j/k: move · e: edit · Space/Enter: toggle · r: refresh'
          : section === 'reminders'
            ? 'h/l: section · j/k: move · a: add · e: edit · d: del · Space/Enter: toggle'
            : section === 'playbook'
              ? 'h/l: section · j/k: move · a: add · e: edit · v: retire · d: del · r: refresh'
              : section === 'loops'
                ? 'h/l: section · j/k: move · a: add · e: edit · R: retro · v: revisions · d: del'
                : section === 'projects'
                  ? 'h/l: section · j/k: move · a: add · e: edit · R: retro · d: del · r: refresh'
                  : section === 'plans'
                    ? 'h/l: section · j/k: move · r: refresh · (read-only)'
                    : 'h/l: section · j/k: move · a: add · e: edit · d: del · r: refresh',
      ),
      statusMessage ? h(Text, { color: THEME.success }, truncateText(statusMessage, 36)) : null,
    ),
  );
}
