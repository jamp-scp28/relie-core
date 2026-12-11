/**
 * Loop retrospective review modal (`openRetroModal`).
 * Shows before/after diffs for loop steps, doneWhen, and hard stops (changes flagged in red),
 * plus Playbook adds, edits, and retires, each with a checkbox and reason why.
 *
 * Pure browser-safe ESM: no Node built-ins.
 */
import { h } from '../lib/h.mjs';
import { openModal } from './modal.mjs';

function withDoc(doc, fn) {
  if (!doc || globalThis.document === doc) return fn();
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function normalizeAnalysisList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push({ summary: trimmed, evidence: [] });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const summary = cleanStr(
      item.summary ?? item.description ?? item.title ?? item.text ?? item.message,
    );
    if (!summary) continue;
    const evidence = Array.isArray(item.evidence)
      ? item.evidence.map((e) => cleanStr(String(e ?? ''))).filter(Boolean)
      : [];
    out.push({ summary, evidence });
  }
  return out;
}

function normalizeStringList(raw) {
  if (!Array.isArray(raw)) {
    const s = cleanStr(raw);
    return s ? s.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
  }
  return raw.map((item) => (typeof item === 'string' ? item.trim() : cleanStr(item?.text ?? item?.label ?? item?.name ?? String(item ?? '')))).filter(Boolean);
}

function normalizeStep(step, idx) {
  if (typeof step === 'string') {
    const label = step.trim() || `Step ${idx + 1}`;
    return {
      raw: step,
      id: '',
      title: '',
      prompt: label,
      label,
      detail: '',
      key: label,
      signature: label,
    };
  }
  if (step && typeof step === 'object') {
    const id = cleanStr(step.id ?? step.key);
    const title = cleanStr(step.title ?? step.name);
    const prompt = cleanStr(step.prompt ?? step.text ?? step.description);
    const label = title || id || prompt || `Step ${idx + 1}`;
    const detail = prompt && prompt !== label ? prompt : id && id !== label ? id : '';
    const key = id || title || prompt || `__idx_${idx}`;
    const signature = JSON.stringify([id, title, prompt]);
    return { raw: step, id, title, prompt, label, detail, key, signature };
  }
  const fallback = String(step ?? '').trim() || `Step ${idx + 1}`;
  return {
    raw: step,
    id: '',
    title: '',
    prompt: fallback,
    label: fallback,
    detail: '',
    key: fallback,
    signature: fallback,
  };
}

/**
 * Computes LCS-paired indices between two arrays based on an equality key selector.
 * @template T
 * @param {T[]} a
 * @param {T[]} b
 * @param {(item: T) => string} keyOf
 * @returns {Array<[number, number]>}
 */
function lcsPairs(a, b, keyOf) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    const ka = keyOf(a[i]);
    for (let j = n - 1; j >= 0; j -= 1) {
      if (ka === keyOf(b[j])) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (keyOf(a[i]) === keyOf(b[j])) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function diffSteps(beforeRaw, afterRaw) {
  const before = (Array.isArray(beforeRaw) ? beforeRaw : []).map(normalizeStep);
  const after = (Array.isArray(afterRaw) ? afterRaw : []).map(normalizeStep);
  const exactMatch =
    before.length === after.length && before.every((item, idx) => item.signature === after[idx].signature);

  if (exactMatch) {
    return {
      changed: false,
      beforeItems: before.map((step, idx) => ({ ...step, index: idx, status: 'unchanged' })),
      afterItems: after.map((step, idx) => ({ ...step, index: idx, status: 'unchanged' })),
    };
  }

  const pairs = lcsPairs(before, after, (s) => s.signature);
  const beforeStatus = new Array(before.length).fill('removed');
  const afterStatus = new Array(after.length).fill('added');

  for (const [bi, ai] of pairs) {
    beforeStatus[bi] = 'unchanged';
    afterStatus[ai] = 'unchanged';
  }

  // Pair remaining items that share the same non-empty id/key as modified.
  const unmatchedAfterByKey = new Map();
  for (let j = 0; j < after.length; j += 1) {
    if (afterStatus[j] !== 'added') continue;
    const k = after[j].id || after[j].key;
    if (!k) continue;
    if (!unmatchedAfterByKey.has(k)) unmatchedAfterByKey.set(k, []);
    unmatchedAfterByKey.get(k).push(j);
  }
  for (let i = 0; i < before.length; i += 1) {
    if (beforeStatus[i] !== 'removed') continue;
    const k = before[i].id || before[i].key;
    const queue = k ? unmatchedAfterByKey.get(k) : null;
    if (queue && queue.length > 0) {
      const j = queue.shift();
      beforeStatus[i] = 'modified';
      afterStatus[j] = 'modified';
    }
  }

  return {
    changed: true,
    beforeItems: before.map((step, idx) => ({ ...step, index: idx, status: beforeStatus[idx] })),
    afterItems: after.map((step, idx) => ({ ...step, index: idx, status: afterStatus[idx] })),
  };
}

function diffHardStops(beforeList, afterList) {
  const changed =
    beforeList.length !== afterList.length || beforeList.some((stop, idx) => stop !== afterList[idx]);
  if (!changed) {
    return {
      changed: false,
      beforeItems: beforeList.map((text, idx) => ({ text, index: idx, status: 'unchanged' })),
      afterItems: afterList.map((text, idx) => ({ text, index: idx, status: 'unchanged' })),
    };
  }

  const pairs = lcsPairs(beforeList, afterList, (s) => s);
  const beforeStatus = new Array(beforeList.length).fill('removed');
  const afterStatus = new Array(afterList.length).fill('added');
  for (const [bi, ai] of pairs) {
    beforeStatus[bi] = 'unchanged';
    afterStatus[ai] = 'unchanged';
  }

  return {
    changed: true,
    beforeItems: beforeList.map((text, idx) => ({ text, index: idx, status: beforeStatus[idx] })),
    afterItems: afterList.map((text, idx) => ({ text, index: idx, status: afterStatus[idx] })),
  };
}

function buildPlaybookMap(current) {
  const map = new Map();
  const pb = current?.playbook;
  if (Array.isArray(pb)) {
    for (const entry of pb) {
      if (entry && typeof entry === 'object' && entry.id !== undefined && entry.id !== null && entry.id !== '') {
        map.set(String(entry.id), entry);
      }
    }
  } else if (pb && typeof pb === 'object') {
    for (const [k, entry] of Object.entries(pb)) {
      if (entry && typeof entry === 'object') map.set(String(entry.id ?? k), entry);
      else if (typeof entry === 'string') map.set(k, { id: k, content: entry });
    }
  }
  return map;
}

function extractPlaybookLists(proposal) {
  const pb = proposal?.playbook;
  if (Array.isArray(pb)) {
    const adds = [];
    const edits = [];
    const retires = [];
    for (const item of pb) {
      if (!item || typeof item !== 'object') continue;
      const op = cleanStr(item.action ?? item.op ?? item.type ?? item.kind).toLowerCase();
      if (op === 'add' || op === 'create' || op === 'insert') adds.push(item);
      else if (op === 'edit' || op === 'update' || op === 'modify') edits.push(item);
      else if (op === 'retire' || op === 'remove' || op === 'delete') retires.push(item);
    }
    return { adds, edits, retires };
  }

  const source = pb && typeof pb === 'object' ? pb : proposal;
  const adds = Array.isArray(source?.add) ? source.add : Array.isArray(source?.adds) ? source.adds : Array.isArray(proposal?.add) ? proposal.add : Array.isArray(proposal?.adds) ? proposal.adds : [];
  const edits = Array.isArray(source?.edit) ? source.edit : Array.isArray(source?.edits) ? source.edits : Array.isArray(proposal?.edit) ? proposal.edit : Array.isArray(proposal?.edits) ? proposal.edits : [];
  const retires = Array.isArray(source?.retire) ? source.retire : Array.isArray(source?.retires) ? source.retires : Array.isArray(proposal?.retire) ? proposal.retire : Array.isArray(proposal?.retires) ? proposal.retires : [];
  return { adds, edits, retires };
}

function normalizePlaybookChanges(current, proposal) {
  const existingMap = buildPlaybookMap(current);
  const raw = extractPlaybookLists(proposal);

  const adds = raw.adds.map((item, idx) => {
    const obj = item && typeof item === 'object' ? item : { content: String(item ?? '') };
    const title = cleanStr(obj.title ?? obj.key ?? obj.name ?? obj.heading);
    const content = cleanStr(obj.content ?? obj.text ?? obj.rule ?? obj.entry ?? obj.body ?? obj.description ?? obj.after ?? obj.value) || title;
    const reason = cleanStr(obj.reason ?? obj.why ?? obj.rationale ?? obj.explanation);
    const scope = cleanStr(obj.scope ?? obj.kind ?? obj.category ?? obj.tag);
    const defaultChecked = obj.checked !== false && obj.selected !== false;
    return { index: idx, title, content, reason, scope, defaultChecked };
  });

  const edits = raw.edits.map((item, idx) => {
    const obj = item && typeof item === 'object' ? item : { id: item };
    const id = obj.id !== undefined && obj.id !== null && obj.id !== '' ? obj.id : obj.entryId ?? obj.playbookId ?? obj.key ?? idx;
    const existing = existingMap.get(String(id));
    const title = cleanStr(obj.title ?? obj.key ?? obj.name ?? existing?.title ?? existing?.key ?? existing?.name);
    const before = cleanStr(obj.before ?? obj.old ?? obj.prev ?? obj.previous ?? obj.from ?? existing?.content ?? existing?.text ?? existing?.rule ?? existing?.entry ?? existing?.body);
    const after = cleanStr(obj.after ?? obj.next ?? obj.new ?? obj.to ?? obj.content ?? obj.text ?? obj.rule ?? obj.entry ?? obj.body ?? obj.patch);
    const reason = cleanStr(obj.reason ?? obj.why ?? obj.rationale ?? obj.explanation);
    const scope = cleanStr(obj.scope ?? obj.kind ?? existing?.scope ?? existing?.kind);
    const defaultChecked = obj.checked !== false && obj.selected !== false;
    return { id, title, before, after, reason, scope, defaultChecked };
  });

  const retires = raw.retires.map((item, idx) => {
    const obj = item && typeof item === 'object' ? item : { id: item };
    const id = obj.id !== undefined && obj.id !== null && obj.id !== '' ? obj.id : obj.entryId ?? obj.playbookId ?? obj.key ?? idx;
    const existing = existingMap.get(String(id));
    const title = cleanStr(obj.title ?? obj.key ?? obj.name ?? existing?.title ?? existing?.key ?? existing?.name);
    const content = cleanStr(obj.content ?? obj.text ?? obj.rule ?? obj.entry ?? obj.body ?? obj.before ?? existing?.content ?? existing?.text ?? existing?.rule ?? existing?.entry ?? existing?.body);
    const reason = cleanStr(obj.reason ?? obj.why ?? obj.rationale ?? obj.explanation);
    const scope = cleanStr(obj.scope ?? obj.kind ?? existing?.scope ?? existing?.kind);
    const defaultChecked = obj.checked !== false && obj.selected !== false;
    return { id, title, content, reason, scope, defaultChecked };
  });

  return { adds, edits, retires };
}

const ICONS = {
  diff: 'M12 3v18M5 8h4M5 16h4M15 8h4M15 16h4',
  alert: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18.2A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.8L13.7 3.9a2 2 0 0 0-3.4 0Z',
  check: 'M8 12.5l2.5 2.5 5-5.5',
  close: 'M18 6 6 18M6 6l12 12',
};

function icon(name, size = 14, circled = false) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      class: 'retro-icon',
    },
    circled ? h('circle', { cx: 12, cy: 12, r: 10 }) : null,
    h('path', { d: ICONS[name] ?? ICONS.check }),
  );
}

function buildSubtitle(current, proposal) {
  const parts = [];
  const goalTitle = cleanStr(proposal?.goalTitle ?? current?.goalTitle);
  const loopName = cleanStr(proposal?.loopName ?? current?.loopName ?? current?.name);
  const sessionId = cleanStr(proposal?.sessionId ?? current?.sessionId);
  if (goalTitle) parts.push(goalTitle);
  if (loopName) parts.push(loopName);
  if (sessionId) parts.push(sessionId.slice(0, 13));
  return parts.join(' • ');
}

function syncCheckboxAttr(cb, checked) {
  cb.checked = Boolean(checked);
  if (typeof cb.setAttribute === 'function') {
    if (cb.checked) cb.setAttribute('checked', '');
    else cb.removeAttribute?.('checked');
  }
}

/**
 * Opens the loop retrospective review modal.
 *
 * @param {object} [opts]
 * @param {object} [opts.current] current loop template & optional playbook entries
 * @param {object} [opts.proposal] proposed loop changes (`steps`, `doneWhen`, `hardStops`) & playbook changes (`add`, `edit`, `retire`)
 * @param {(payload: { steps: any[], doneWhen: string, hardStops: string[], add: number[], edit: any[], retire: any[] }) => any} [opts.onApply]
 * @param {() => any} [opts.onDiscard]
 * @param {() => void} [opts.onClose]
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 */
export function openRetroModal({
  current = {},
  proposal = {},
  analysis = null,
  readOnly = false,
  onApply = null,
  onDiscard = null,
  onClose = null,
  container = null,
  doc = globalThis.document,
} = {}) {
  if (!doc) throw new Error('openRetroModal requires a document');

  return withDoc(doc, () => {
    const cur = current && typeof current === 'object' ? current : {};
    const prop = proposal && typeof proposal === 'object' ? proposal : {};
    const propLoop = prop.loop && typeof prop.loop === 'object' ? prop.loop : prop;

    const beforeSteps = Array.isArray(cur.steps) ? cur.steps : [];
    const rawAfterSteps = propLoop.steps !== undefined ? propLoop.steps : prop.steps;
    const afterSteps = Array.isArray(rawAfterSteps) ? rawAfterSteps : beforeSteps;
    const stepsDiff = diffSteps(beforeSteps, afterSteps);

    const beforeDoneWhen = String(cur.doneWhen ?? cur.done_when ?? '');
    const rawAfterDoneWhen =
      propLoop.doneWhen !== undefined
        ? propLoop.doneWhen
        : propLoop.done_when !== undefined
          ? propLoop.done_when
          : prop.doneWhen !== undefined
            ? prop.doneWhen
            : prop.done_when;
    const afterDoneWhen = rawAfterDoneWhen !== undefined ? String(rawAfterDoneWhen ?? '') : beforeDoneWhen;
    const doneWhenChanged = beforeDoneWhen !== afterDoneWhen;

    const beforeHardStops = normalizeStringList(cur.hardStops ?? cur.hard_stops);
    const rawAfterHardStops =
      propLoop.hardStops !== undefined
        ? propLoop.hardStops
        : propLoop.hard_stops !== undefined
          ? propLoop.hard_stops
          : prop.hardStops !== undefined
            ? prop.hardStops
            : prop.hard_stops;
    const afterHardStops = rawAfterHardStops !== undefined ? normalizeStringList(rawAfterHardStops) : beforeHardStops;
    const hardStopsDiff = diffHardStops(beforeHardStops, afterHardStops);

    const playbook = normalizePlaybookChanges(cur, prop);

    const rawAnalysis =
      (analysis && typeof analysis === 'object' ? analysis : null) ??
      (prop.analysis && typeof prop.analysis === 'object' ? prop.analysis : null) ??
      (cur.analysis && typeof cur.analysis === 'object' ? cur.analysis : null) ??
      prop;
    const gaps = normalizeAnalysisList(rawAnalysis?.gaps);
    const bugs = normalizeAnalysisList(rawAnalysis?.bugs);
    const interventions = normalizeAnalysisList(rawAnalysis?.interventions);

    let state = { busy: false, busyAction: null, error: null };
    const sectionState = {
      steps: stepsDiff.changed,
      doneWhen: doneWhenChanged,
      hardStops: hardStopsDiff.changed,
    };
    const addChecked = playbook.adds.map((item) => item.defaultChecked);
    const editChecked = playbook.edits.map((item) => item.defaultChecked);
    const retireChecked = playbook.retires.map((item) => item.defaultChecked);
    const allCheckboxes = [];

    const setText = (el, value) => el.replaceChildren(doc.createTextNode(String(value ?? '')));

    const makeCheckbox = (cls, initial, onToggle, attrs = {}) => {
      const cb = h('input', {
        type: 'checkbox',
        class: cls,
        checked: Boolean(initial),
        ...attrs,
        onChange: () => {
          syncCheckboxAttr(cb, cb.checked);
          onToggle(Boolean(cb.checked));
          updateDecision();
        },
      });
      syncCheckboxAttr(cb, initial);
      allCheckboxes.push(cb);
      return cb;
    };

    const renderSectionToggle = (cls, labelText, initial, onToggle) =>
      h(
        'label',
        { class: 'retro-toggle' },
        makeCheckbox(['retro-section-toggle', cls], initial, onToggle),
        h('span', { class: 'retro-toggle-label' }, labelText),
      );

    // 1. Context strip
    const summaryText = cleanStr(prop.summary ?? prop.reason ?? prop.rationale);
    const totalProposedChanges =
      (stepsDiff.changed ? 1 : 0) +
      (doneWhenChanged ? 1 : 0) +
      (hardStopsDiff.changed ? 1 : 0) +
      playbook.adds.length +
      playbook.edits.length +
      playbook.retires.length;

    const autoLeadParts = [];
    if (stepsDiff.changed) autoLeadParts.push('step list');
    if (doneWhenChanged) autoLeadParts.push('doneWhen');
    if (hardStopsDiff.changed) autoLeadParts.push('hard stops');
    const pbCount = playbook.adds.length + playbook.edits.length + playbook.retires.length;
    if (pbCount > 0) autoLeadParts.push(`${pbCount} playbook update${pbCount === 1 ? '' : 's'}`);
    const defaultLead = autoLeadParts.length ? `Proposed updates to ${autoLeadParts.join(', ')}.` : 'No template or playbook changes proposed.';

    const reasonEl = h(
      'div',
      { class: ['retro-reason', hardStopsDiff.changed ? 'is-danger' : ''] },
      h(
        'span',
        { class: ['retro-reason-icon', hardStopsDiff.changed ? 'is-danger' : ''] },
        icon(hardStopsDiff.changed ? 'alert' : 'diff', 16, !hardStopsDiff.changed),
      ),
      h(
        'div',
        { class: 'retro-reason-text' },
        h('p', { class: 'retro-reason-lead' }, summaryText || defaultLead),
        hardStopsDiff.changed
          ? h('p', { class: 'retro-reason-sub is-danger' }, 'Hard stops changed — review safety guardrails flagged in red.')
          : null,
      ),
      totalProposedChanges > 0
        ? h('span', { class: 'retro-reason-count' }, `${totalProposedChanges} change${totalProposedChanges === 1 ? '' : 's'}`)
        : null,
    );

    const renderSectionHead = (title, badgeText, badgeCls, toggleNode = null) =>
      h(
        'div',
        { class: 'retro-section-head' },
        h(
          'div',
          { class: 'retro-section-title-group' },
          h('h4', { class: 'retro-section-title' }, title),
          h('span', { class: ['retro-badge', badgeCls] }, badgeText),
        ),
        toggleNode,
      );

    const renderAnalysisSection = (cls, title, emptyText, items) =>
      h(
        'section',
        { class: ['retro-section', 'retro-analysis', cls] },
        renderSectionHead(
          title,
          items.length > 0 ? `${items.length}` : 'None',
          items.length > 0 ? 'is-changed' : 'is-muted',
        ),
        items.length === 0
          ? h('div', { class: 'retro-empty' }, emptyText)
          : h(
              'ul',
              { class: 'retro-analysis-list' },
              items.map((item) =>
                h(
                  'li',
                  { class: 'retro-analysis-item' },
                  h('div', { class: 'retro-analysis-summary' }, item.summary),
                  item.evidence.length > 0
                    ? h(
                        'div',
                        { class: 'retro-analysis-evidence' },
                        ...item.evidence.map((ev) => h('span', { class: 'retro-evidence-chip' }, ev)),
                      )
                    : null,
                ),
              ),
            ),
      );

    const gapsSection = renderAnalysisSection('retro-gaps', 'Gaps', 'No gaps reported.', gaps);
    const bugsSection = renderAnalysisSection('retro-bugs', 'Bugs', 'No bugs reported.', bugs);
    const interventionsSection = renderAnalysisSection(
      'retro-interventions',
      'Interventions',
      'No human interventions reported.',
      interventions,
    );

    // 2. Steps before/after
    const stepsReason = cleanStr(prop.stepsReason ?? prop.reasons?.steps);
    const renderStepItem = (item, idx) =>
      h(
        'li',
        { class: ['retro-step-item', `is-${item.status}`] },
        h('span', { class: 'retro-step-index' }, `${idx + 1}.`),
        h(
          'div',
          { class: 'retro-step-body' },
          h('div', { class: 'retro-step-label' }, item.label),
          item.detail ? h('div', { class: 'retro-step-detail' }, item.detail) : null,
        ),
        item.status !== 'unchanged'
          ? h(
              'span',
              { class: ['retro-diff-tag', `is-${item.status}`] },
              item.status === 'added' ? 'Added' : item.status === 'removed' ? 'Removed' : 'Edited',
            )
          : null,
      );

    const stepsSection = h(
      'section',
      { class: ['retro-section', 'retro-steps', stepsDiff.changed ? 'is-changed' : 'is-unchanged'] },
      renderSectionHead(
        'Steps',
        stepsDiff.changed ? 'Changed' : 'Unchanged',
        stepsDiff.changed ? 'is-changed' : 'is-muted',
        stepsDiff.changed
          ? renderSectionToggle('retro-steps-toggle', 'Apply step changes', sectionState.steps, (val) => {
              sectionState.steps = val;
            })
          : null,
      ),
      stepsReason ? h('div', { class: 'retro-section-reason' }, `Why: ${stepsReason}`) : null,
      h(
        'div',
        { class: 'retro-diff-cols' },
        h(
          'div',
          { class: 'retro-diff-col is-before' },
          h('div', { class: 'retro-diff-col-label' }, `Before (${stepsDiff.beforeItems.length})`),
          stepsDiff.beforeItems.length
            ? h('ol', { class: 'retro-step-list is-before' }, stepsDiff.beforeItems.map(renderStepItem))
            : h('div', { class: 'retro-empty' }, 'No steps'),
        ),
        h(
          'div',
          { class: 'retro-diff-col is-after' },
          h('div', { class: 'retro-diff-col-label' }, `After (${stepsDiff.afterItems.length})`),
          stepsDiff.afterItems.length
            ? h('ol', { class: 'retro-step-list is-after' }, stepsDiff.afterItems.map(renderStepItem))
            : h('div', { class: 'retro-empty' }, 'No steps'),
        ),
      ),
    );

    // 3. doneWhen before/after
    const doneWhenReason = cleanStr(prop.doneWhenReason ?? prop.reasons?.doneWhen);
    const doneWhenSection = h(
      'section',
      { class: ['retro-section', 'retro-done-when', doneWhenChanged ? 'is-changed' : 'is-unchanged'] },
      renderSectionHead(
        'Done when',
        doneWhenChanged ? 'Changed' : 'Unchanged',
        doneWhenChanged ? 'is-changed' : 'is-muted',
        doneWhenChanged
          ? renderSectionToggle('retro-done-when-toggle', 'Apply doneWhen change', sectionState.doneWhen, (val) => {
              sectionState.doneWhen = val;
            })
          : null,
      ),
      doneWhenReason ? h('div', { class: 'retro-section-reason' }, `Why: ${doneWhenReason}`) : null,
      doneWhenChanged
        ? h(
            'div',
            { class: 'retro-diff-cols' },
            h(
              'div',
              { class: 'retro-diff-col is-before' },
              h('div', { class: 'retro-diff-col-label' }, 'Before'),
              h('div', { class: ['retro-text-box', 'is-before', !beforeDoneWhen ? 'is-empty' : ''] }, beforeDoneWhen || 'Not set'),
            ),
            h(
              'div',
              { class: 'retro-diff-col is-after' },
              h('div', { class: 'retro-diff-col-label' }, 'After'),
              h('div', { class: ['retro-text-box', 'is-after', !afterDoneWhen ? 'is-empty' : ''] }, afterDoneWhen || 'Not set'),
            ),
          )
        : h('div', { class: ['retro-text-box', !beforeDoneWhen ? 'is-empty' : ''] }, beforeDoneWhen || 'Not set'),
    );

    // 4. Hard stops (changes flagged in red)
    const hardStopsReason = cleanStr(prop.hardStopsReason ?? prop.reasons?.hardStops);
    const renderStopItem = (item) => {
      const flagged = item.status !== 'unchanged';
      return h(
        'li',
        { class: ['retro-stop-item', `is-${item.status}`, flagged ? 'is-danger' : ''] },
        h('span', { class: 'retro-stop-text' }, item.text),
        flagged
          ? h('span', { class: 'retro-diff-tag is-danger' }, item.status === 'added' ? 'Added' : 'Removed')
          : null,
      );
    };

    const hardStopsSection = h(
      'section',
      {
        class: [
          'retro-section',
          'retro-hard-stops',
          hardStopsDiff.changed ? 'is-changed is-danger' : 'is-unchanged',
        ],
      },
      renderSectionHead(
        'Hard stops',
        hardStopsDiff.changed ? 'Changed — review' : 'Unchanged',
        hardStopsDiff.changed ? 'is-danger' : 'is-muted',
        hardStopsDiff.changed
          ? renderSectionToggle('retro-hard-stops-toggle', 'Apply hard stop changes', sectionState.hardStops, (val) => {
              sectionState.hardStops = val;
            })
          : null,
      ),
      hardStopsReason ? h('div', { class: 'retro-section-reason' }, `Why: ${hardStopsReason}`) : null,
      hardStopsDiff.changed
        ? h(
            'div',
            { class: 'retro-diff-cols' },
            h(
              'div',
              { class: 'retro-diff-col is-before' },
              h('div', { class: 'retro-diff-col-label' }, `Before (${hardStopsDiff.beforeItems.length})`),
              hardStopsDiff.beforeItems.length
                ? h('ul', { class: 'retro-stop-list is-before' }, hardStopsDiff.beforeItems.map(renderStopItem))
                : h('div', { class: 'retro-empty' }, 'None'),
            ),
            h(
              'div',
              { class: 'retro-diff-col is-after' },
              h('div', { class: 'retro-diff-col-label' }, `After (${hardStopsDiff.afterItems.length})`),
              hardStopsDiff.afterItems.length
                ? h('ul', { class: 'retro-stop-list is-after' }, hardStopsDiff.afterItems.map(renderStopItem))
                : h('div', { class: 'retro-empty' }, 'None'),
            ),
          )
        : hardStopsDiff.beforeItems.length
          ? h('ul', { class: 'retro-stop-list' }, hardStopsDiff.beforeItems.map(renderStopItem))
          : h('div', { class: 'retro-empty' }, 'None configured'),
    );

    // 5. Playbook adds, edits, and retires (each with checkbox + reason why)
    const renderPlaybookItem = ({ op, opLabel, checkbox, title, id, scope, contentNode, reason }) =>
      h(
        'label',
        { class: ['retro-playbook-item', `is-${op}`] },
        checkbox,
        h(
          'div',
          { class: 'retro-playbook-item-body' },
          h(
            'div',
            { class: 'retro-playbook-item-head' },
            h('span', { class: ['retro-playbook-op', `is-${op}`] }, opLabel),
            title ? h('span', { class: 'retro-playbook-title' }, title) : null,
            id != null ? h('span', { class: 'retro-playbook-id' }, `#${id}`) : null,
            scope ? h('span', { class: 'retro-playbook-scope' }, scope) : null,
          ),
          contentNode,
          h('div', { class: 'retro-item-reason' }, h('span', { class: 'retro-reason-label' }, 'Why: '), reason || '—'),
        ),
      );

    const renderAddItem = (item, i) =>
      renderPlaybookItem({
        op: 'add',
        opLabel: 'Add',
        checkbox: makeCheckbox(
          ['retro-item-checkbox', 'retro-add-checkbox'],
          addChecked[i],
          (val) => {
            addChecked[i] = val;
          },
          { 'data-index': String(i), 'aria-label': `Add playbook entry ${item.title || i + 1}` },
        ),
        title: item.title,
        scope: item.scope,
        contentNode:
          item.content && item.content !== item.title ? h('div', { class: 'retro-playbook-content' }, item.content) : null,
        reason: item.reason,
      });

    const renderEditItem = (item, i) =>
      renderPlaybookItem({
        op: 'edit',
        opLabel: 'Edit',
        checkbox: makeCheckbox(
          ['retro-item-checkbox', 'retro-edit-checkbox'],
          editChecked[i],
          (val) => {
            editChecked[i] = val;
          },
          { 'data-id': String(item.id), 'aria-label': `Edit playbook entry ${item.title || item.id}` },
        ),
        title: item.title,
        id: item.id,
        scope: item.scope,
        contentNode: h(
          'div',
          { class: 'retro-playbook-diff' },
          item.before ? h('div', { class: 'retro-playbook-before' }, item.before) : null,
          item.after ? h('div', { class: 'retro-playbook-after' }, item.after) : null,
        ),
        reason: item.reason,
      });

    const renderRetireItem = (item, i) =>
      renderPlaybookItem({
        op: 'retire',
        opLabel: 'Retire',
        checkbox: makeCheckbox(
          ['retro-item-checkbox', 'retro-retire-checkbox'],
          retireChecked[i],
          (val) => {
            retireChecked[i] = val;
          },
          { 'data-id': String(item.id), 'aria-label': `Retire playbook entry ${item.title || item.id}` },
        ),
        title: item.title,
        id: item.id,
        scope: item.scope,
        contentNode:
          item.content && item.content !== item.title
            ? h('div', { class: 'retro-playbook-content is-retired' }, item.content)
            : null,
        reason: item.reason,
      });

    const renderPlaybookGroup = (cls, title, items, renderItem) =>
      items.length
        ? h(
            'div',
            { class: ['retro-playbook-group', cls] },
            h('div', { class: 'retro-playbook-group-title' }, `${title} (${items.length})`),
            h('div', { class: 'retro-playbook-list' }, items.map(renderItem)),
          )
        : null;

    const playbookSection = h(
      'section',
      { class: 'retro-section retro-playbook' },
      renderSectionHead(
        'Playbook',
        pbCount > 0 ? `${pbCount} update${pbCount === 1 ? '' : 's'}` : 'No changes',
        pbCount > 0 ? 'is-changed' : 'is-muted',
      ),
      pbCount === 0
        ? h('div', { class: 'retro-empty' }, 'No playbook changes proposed.')
        : h(
            'div',
            { class: 'retro-playbook-groups' },
            renderPlaybookGroup('retro-playbook-adds', 'Add', playbook.adds, renderAddItem),
            renderPlaybookGroup('retro-playbook-edits', 'Edit', playbook.edits, renderEditItem),
            renderPlaybookGroup('retro-playbook-retires', 'Retire', playbook.retires, renderRetireItem),
          ),
    );

    const errorEl = h('div', { class: 'modal-error' });
    const bodyNode = h(
      'div',
      { class: 'retro-root' },
      reasonEl,
      gapsSection,
      bugsSection,
      interventionsSection,
      stepsSection,
      doneWhenSection,
      hardStopsSection,
      playbookSection,
      errorEl,
    );

    const goalId = prop.goalId ?? cur.goalId;
    const loopName = cleanStr(prop.loopName ?? cur.loopName ?? cur.name);
    const kickerText = ['Loop retro', loopName].filter(Boolean).join(' • ');
    const kickerEl = h('span', { class: 'retro-kicker' }, kickerText);
    const pillEl = h(
      'span',
      { class: ['retro-pill', hardStopsDiff.changed ? 'is-danger' : ''] },
      icon(hardStopsDiff.changed ? 'alert' : 'diff', 12, !hardStopsDiff.changed),
      h('span', null, hardStopsDiff.changed ? 'Hard stops changed' : 'Proposed changes'),
    );

    const modalTitle =
      cleanStr(prop.title ?? cur.title) ||
      (goalId != null ? `Retro review — Goal #${goalId}` : loopName ? `Retro review — ${loopName}` : 'Loop retrospective');

    const modal = openModal({
      category: h('span', { class: 'retro-category' }, kickerEl, pillEl),
      title: modalTitle,
      subtitle: buildSubtitle(cur, prop),
      body: bodyNode,
      actions: [],
      onClose,
      container,
      doc,
    });
    modal.dialog.className = `${modal.dialog.className} retro-dialog`.trim();
    modal.closeButton.replaceChildren(icon('close', 15));

    const decisionValue = h('code', { class: 'retro-decision-value' });
    const decisionEl = h(
      'div',
      { class: 'retro-decision' },
      h('span', { class: 'retro-decision-label' }, 'Selected'),
      decisionValue,
    );
    const discardBtn = h(
      'button',
      { type: 'button', class: 'btn retro-discard', onClick: () => void handleDiscard() },
      'Discard',
    );
    const primaryLabel = h('span', null, 'Apply');
    const primaryBtn = h(
      'button',
      { type: 'button', class: 'btn btn-primary retro-primary', onClick: () => void handleApply() },
      icon('check', 13),
      primaryLabel,
    );
    modal.setActions([decisionEl, h('div', { class: 'retro-footer-buttons' }, discardBtn, primaryBtn)]);

    function buildPayload() {
      const add = [];
      for (let i = 0; i < playbook.adds.length; i += 1) {
        if (addChecked[i]) add.push(i);
      }
      const edit = [];
      for (let i = 0; i < playbook.edits.length; i += 1) {
        if (editChecked[i]) edit.push(playbook.edits[i].id);
      }
      const retire = [];
      for (let i = 0; i < playbook.retires.length; i += 1) {
        if (retireChecked[i]) retire.push(playbook.retires[i].id);
      }
      return {
        steps: stepsDiff.changed && sectionState.steps ? afterSteps : beforeSteps,
        doneWhen: doneWhenChanged && sectionState.doneWhen ? afterDoneWhen : beforeDoneWhen,
        hardStops: hardStopsDiff.changed && sectionState.hardStops ? afterHardStops : beforeHardStops,
        add,
        edit,
        retire,
      };
    }

    function updateDecision() {
      const payload = buildPayload();
      const parts = [];
      if (stepsDiff.changed && sectionState.steps) parts.push('steps');
      if (doneWhenChanged && sectionState.doneWhen) parts.push('doneWhen');
      if (hardStopsDiff.changed && sectionState.hardStops) parts.push('hardStops');
      if (payload.add.length) parts.push(`+${payload.add.length} add`);
      if (payload.edit.length) parts.push(`${payload.edit.length} edit`);
      if (payload.retire.length) parts.push(`${payload.retire.length} retire`);
      setText(decisionValue, parts.length ? parts.join(' • ') : 'No changes selected');
      decisionValue.className = parts.length ? 'retro-decision-value' : 'retro-decision-value is-empty';
    }

    function syncControls() {
      if (modal.isClosed()) return;
      for (const cb of allCheckboxes) cb.disabled = state.busy || Boolean(readOnly);
      primaryBtn.disabled = state.busy || Boolean(readOnly);
      discardBtn.disabled = state.busy;
      modal.closeButton.disabled = state.busy;
      setText(
        primaryLabel,
        readOnly ? 'Applied' : state.busy && state.busyAction === 'apply' ? 'Applying…' : 'Apply',
      );
      setText(
        discardBtn,
        readOnly ? 'Close' : state.busy && state.busyAction === 'discard' ? 'Discarding…' : 'Discard',
      );
      errorEl.replaceChildren(...(state.error ? [doc.createTextNode(state.error)] : []));
      updateDecision();
    }

    const run = async (action, fn) => {
      if (state.busy || modal.isClosed()) return;
      state = { ...state, busy: true, busyAction: action, error: null };
      syncControls();
      try {
        await fn();
      } catch (err) {
        if (modal.isClosed()) return;
        state = { ...state, busy: false, busyAction: null, error: err?.message ?? String(err) };
        syncControls();
      }
    };

    const handleApply = () =>
      run('apply', async () => {
        const res = await onApply?.(buildPayload());
        if (modal.isClosed()) return;
        if (res?.close === false) {
          state = { ...state, busy: false, busyAction: null, error: null };
          syncControls();
          return;
        }
        modal.close();
      });

    const handleDiscard = () =>
      run('discard', async () => {
        const res = await onDiscard?.();
        if (modal.isClosed()) return;
        if (res?.close === false) {
          state = { ...state, busy: false, busyAction: null, error: null };
          syncControls();
          return;
        }
        modal.close();
      });

    syncControls();

    return {
      ...modal,
      getState: () => state,
      getPayload: buildPayload,
      elements: {
        root: bodyNode,
        reason: reasonEl,
        gaps: gapsSection,
        bugs: bugsSection,
        interventions: interventionsSection,
        steps: stepsSection,
        doneWhen: doneWhenSection,
        hardStops: hardStopsSection,
        playbook: playbookSection,
        decision: decisionValue,
        discard: discardBtn,
        primary: primaryBtn,
        error: errorEl,
      },
    };
  });
}
