/**
 * Cockpit right region. Moved verbatim from main.mjs `renderRight`.
 * `ctx` carries the app-scope pieces it needs (store, DOM regions, actions); main.mjs builds it.
 *
 * @param {object} st  store state
 * @param {{ addGoalNote, answer, confirmDeleteNote, confirmDetachLoop, contextInput, currentGoal, doc, goalAction, goalStatusChip, isResuming, noteEditInput, noteInput, openBatchModalFor, openChatModalForSession, openConfigModalFor, openPauseReviewModalFor, openSession, regions, rightPersistentInputs, saveEditedNote, saveGoalContext, saveGoalSpec, setGoalLoop, specDoneInput, specRulesInput, store, toggleRightPanel }} ctx
 */
import { h, mount } from '../../lib/h.mjs';
import { elapsedLabel, isClosed, isRunning, statusLabel, statusText } from '../../lib/goals.mjs';
import { renderLoopPanel } from '../loop-panel.mjs';
import { describeLoopActivity } from '../../lib/loop-activity.mjs';
import { renderApprovalCard } from '../approval-card.mjs';
import { renderMarkdown } from '../../lib/markdown.mjs';
import { DONE_STATUSES, buildActivityStream, describeGoalProgress, sessionTitle, svgIcon } from './shared.mjs';

export function renderRight(st, ctx) {
  const { addGoalNote, answer, confirmDeleteNote, confirmDetachLoop, contextInput, currentGoal, doc, goalAction, goalStatusChip, isResuming, noteEditInput, noteInput, openBatchModalFor, openChatModalForSession, openConfigModalFor, openPauseReviewModalFor, openSession, regions, rightPersistentInputs, saveEditedNote, saveGoalContext, saveGoalSpec, setGoalLoop, specDoneInput, specRulesInput, store, toggleRightPanel } = ctx;
  const g = currentGoal();
  const d = g && st.goalDetail?.goal?.id === g.id ? st.goalDetail : null;

  mount(
    regions.rightHead,
    h(
      'div',
      { class: 'side-out-head-row' },
      h(
        'div',
        null,
        h('span', { class: 'side-out-kicker' }, 'GENERATED OUTPUTS & ARTIFACTS'),
        h('h2', { class: 'side-out-title' }, 'Outputs & Activity'),
      ),
      h('button', { type: 'button', class: 'side-out-collapse', title: 'Hide panel (Ctrl+.)', 'aria-label': 'Hide outputs panel', onClick: toggleRightPanel }, '»'),
    ),
  );

  if (!g) {
    mount(regions.rightOutputs, h('div', { class: 'empty' }, 'Select a goal to inspect outputs, sessions, and notes.'));
    mount(regions.rightActivity, h('div', null));
    return;
  }

  const batches = d?.batches ?? [];
  const sessions = d?.sessions ?? [];
  const notes = d?.notes ?? [];
  const totalNotes = d?.totalNotes ?? notes.length;
  const specGoal = d?.goal?.id === g.id ? { ...g, ...d.goal } : g;
  const editingContext = st.editingContextGoalId === g.id;
  const editingSpec = st.editingSpecGoalId === g.id;
  const visibleNotes = st.showAllNotes ? notes : notes.slice(0, 4);
  const activityItems = buildActivityStream({ detail: d, approvals: st.approvals, output: st.output });
  const goalSessionIds = new Set(sessions.map((s) => s.id));
  const goalApprovals = (st.approvals ?? []).filter((a) => !a.sessionId || goalSessionIds.has(a.sessionId));
  const approvalSessions = new Set(goalApprovals.map((a) => a.sessionId ?? a.session));
  const { percent: progress, basis: progressBasis } = describeGoalProgress(g, d);

  const activeEl = doc?.activeElement;
  const savedFocus = rightPersistentInputs.includes(activeEl)
    ? { el: activeEl, start: activeEl.selectionStart, end: activeEl.selectionEnd }
    : null;

  mount(
    regions.rightOutputs,
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h(
        'section',
        { class: 'side-out-card side-out-status' },
        h('div', { class: 'goal-progress' },
          h('div', { class: 'goal-progress-head' },
            h('span', { class: 'goal-progress-label' }, 'Status & Progress'),
            goalStatusChip(g),
          ),
          h('div', { class: 'goal-progress-track', role: 'progressbar', 'aria-valuenow': String(progress), 'aria-valuemin': '0', 'aria-valuemax': '100' },
            h('div', { class: 'goal-progress-fill', style: { width: `${progress}%` } }),
          ),
          h('div', { class: 'side-out-progress-meta' },
            h('span', { class: 'faint', title: 'What the percentage is measured on' }, `${progress}% complete${progressBasis ? ` · ${progressBasis}` : ''}`),
            g.liveSessions > 0 ? h('span', { class: 'chip chip-run' }, `${g.liveSessions} live`) : null,
            g.autopilot ? h('span', { class: 'chip' }, 'auto') : null,
          ),
        ),
      ),
      // Wait for the detail so a goal with a loop never flashes the attach picker.
      d && (d.loop || !isClosed(g.status))
        ? renderLoopPanel(
            h,
            // Closed goals keep their ledger visible, with the controls disabled.
            {
              loop: d.loop,
              loops: st.loops,
              busy: st.loopBusy,
              closed: isClosed(g.status),
              activity: describeLoopActivity({ goal: g, detail: d, worker: st.worker, resuming: isResuming(g.id) }),
              resuming: isResuming(g.id),
            },
            {
              onAttach: (templateId) => void setGoalLoop(g, templateId),
              onDetach: () => confirmDetachLoop(g, d.loop),
              onPause: () => void goalAction('pause', g),
              onReviewPause: () => openPauseReviewModalFor(g, d),
              onResume: () => openPauseReviewModalFor(g, d),
              onComplete: () => void goalAction('done', g),
              onOpenSession: openSession,
              onOpenBatch: (id) => openBatchModalFor({ batch: batches.find((b) => b.id === id) ?? { id } }),
              onManageLoops: () => openConfigModalFor('loops'),
            },
          )
        : null,
      goalApprovals.length
        ? h(
            'section',
            { class: ['side-out-card', 'side-out-needs', 'needs-attention'] },
            h('div', { class: 'card-title' }, `⚠ Needs you (${goalApprovals.length})`),
            ...goalApprovals.map((a) => {
              const sid = a.sessionId ?? a.session;
              const owner = sessions.find((s) => s.id === sid);
              return renderApprovalCard(h, a, {
                className: 'side-out-approval',
                sessionLabel: owner ? sessionTitle(owner, { goal: g }) : sid ? String(sid).slice(0, 13) : '',
                onAnswer: (ap, allow, always) => void answer(ap, allow, always),
                onOpen: sid ? () => openChatModalForSession(sid) : undefined,
              });
            }),
          )
        : null,
      // A goal with a loop shows its pause in the Loop card; this banner is for loop-less goals.
      d?.blockedReason && !d.loop
        ? h(
            'div',
            { class: 'banner banner-wait' },
            h('strong', null, '◐ Paused: '),
            d.blockedReason,
            d.pending ? h('div', { class: 'banner-sub' }, `Pending ${d.pending.kind}: ${String(d.pending.text ?? '').slice(0, 160)}`) : null,
            h('div', null, h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => openPauseReviewModalFor(g, d) }, 'Resume…', h('kbd', null, 'u'))),
          )
        : null,
      batches.length
        ? h(
            'section',
            { class: 'side-out-list' },
            h('h3', { class: 'side-out-section-title' }, `Batch Outputs (${batches.length})`),
            ...batches.slice(0, 6).map((b) => {
              const tasks = b.tasks ?? [];
              const done = tasks.filter((t) => DONE_STATUSES.has(String(t.status ?? '').toLowerCase())).length;
              const toneCls = isRunning(b.status) ? '' : DONE_STATUSES.has(String(b.status ?? '').toLowerCase()) ? 'is-cyan' : 'is-amber';
              return h(
                'div',
                {
                  class: 'side-out-item is-clickable',
                  onClick: () => openBatchModalFor({ batch: b }),
                },
                h(
                  'div',
                  { class: 'side-out-item-main' },
                  h('div', { class: ['side-out-item-icon', toneCls] }, svgIcon('layers', 15)),
                  h(
                    'div',
                    { class: 'side-out-item-text' },
                    h('span', { class: 'side-out-item-title' }, `#${b.id} ${b.title || 'Work Batch'}`),
                    h(
                      'span',
                      { class: 'side-out-item-sub' },
                      `${statusLabel(b.status)}${tasks.length ? ` • ${done}/${tasks.length} tasks` : ''}${b.integrationBranch ? ` • ${b.integrationBranch}` : ''}`,
                    ),
                  ),
                ),
                h('span', { class: 'btn btn-small' }, 'Inspect'),
              );
            }),
          )
        : null,
      h(
        'section',
        { class: 'side-out-list' },
        h('h3', { class: 'side-out-section-title' }, `Sessions (${sessions.length})`),
        ...(sessions.length
          ? sessions.slice(0, 6).map((s) => {
              const needsYou = approvalSessions.has(s.id);
              const tone = needsYou ? 'amber' : isRunning(s.status) ? 'azure' : DONE_STATUSES.has(String(s.status ?? '').toLowerCase()) ? 'emerald' : 'muted';
              return h(
                'div',
                {
                  class: ['side-out-item', 'side-out-session', `is-tone-${tone}`, 'is-clickable', needsYou ? 'needs-attention' : ''],
                  onClick: () => openChatModalForSession(s.id),
                },
                h(
                  'div',
                  { class: 'side-out-item-main' },
                  h('div', { class: ['side-out-item-icon', s.parentId ? 'is-violet' : isRunning(s.status) ? '' : 'is-emerald'] }, svgIcon('chat', 15)),
                  h(
                    'div',
                    { class: 'side-out-item-text' },
                    h('span', { class: 'side-out-item-title' }, sessionTitle(s, { goal: g })),
                    h(
                      'span',
                      { class: 'side-out-item-sub' },
                      `${statusText(s.status, s.updatedAt, { backgroundAgents: s.backgroundAgents, backgroundCommands: s.backgroundCommands })}${s.model || s.engine ? ` • ${s.model || s.engine}` : ''}${needsYou ? ' • needs you' : ''}`,
                    ),
                  ),
                ),
                h('span', { class: 'btn btn-small' }, needsYou ? 'Reply' : 'Chat'),
              );
            })
          : [h('div', { class: 'empty' }, 'No sessions yet. Press n to start one.')]),
      ),
      h(
        'article',
        { class: 'side-out-card side-out-refs' },
        h(
          'div',
          { class: 'side-out-card-head' },
          h('div', { class: 'card-title' }, 'References & Release'),
          !editingContext
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  disabled: st.savingGoalField,
                  onClick: () => {
                    contextInput.value = specGoal.context ?? '';
                    store.setState({ editingContextGoalId: g.id });
                    setTimeout(() => contextInput.focus?.(), 0);
                  },
                },
                String(specGoal.context ?? '').trim() ? 'Edit' : 'Add',
              )
            : null,
        ),
        editingContext
          ? h(
              'div',
              { class: 'side-out-editor' },
              contextInput,
              h(
                'div',
                { class: 'side-out-editor-actions' },
                h('button', { type: 'button', class: 'btn btn-small btn-primary', disabled: st.savingGoalField, onClick: () => void saveGoalContext(g) }, st.savingGoalField ? 'Saving…' : 'Save'),
                h('button', { type: 'button', class: 'btn btn-small', disabled: st.savingGoalField, onClick: () => store.setState({ editingContextGoalId: null }) }, 'Cancel'),
                h('span', { class: 'faint' }, 'Markdown & links supported · Ctrl+Enter'),
              ),
            )
          : String(specGoal.context ?? '').trim()
            ? h('div', { class: 'md side-out-refs-body', html: renderMarkdown(specGoal.context) })
            : h('div', { class: 'faint' }, 'No references or release links yet — add QA links, build URLs, or release notes.'),
      ),
      h(
        'article',
        { class: 'side-out-card side-out-spec' },
        h(
          'div',
          { class: 'side-out-card-head' },
          h('div', { class: 'card-title' }, 'Goal Spec & Notes'),
          !editingSpec
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  disabled: st.savingGoalField,
                  onClick: () => {
                    specDoneInput.value = specGoal.doneWhen ?? '';
                    specRulesInput.value = specGoal.rules ?? '';
                    store.setState({ editingSpecGoalId: g.id });
                    setTimeout(() => specDoneInput.focus?.(), 0);
                  },
                },
                'Edit spec',
              )
            : null,
        ),
        editingSpec
          ? h(
              'div',
              { class: 'side-out-editor' },
              h('label', { class: 'side-out-editor-label' }, 'Done when'),
              specDoneInput,
              h('label', { class: 'side-out-editor-label' }, 'Rules'),
              specRulesInput,
              h(
                'div',
                { class: 'side-out-editor-actions' },
                h('button', { type: 'button', class: 'btn btn-small btn-primary', disabled: st.savingGoalField, onClick: () => void saveGoalSpec(g) }, st.savingGoalField ? 'Saving…' : 'Save'),
                h('button', { type: 'button', class: 'btn btn-small', disabled: st.savingGoalField, onClick: () => store.setState({ editingSpecGoalId: null }) }, 'Cancel'),
              ),
            )
          : h(
              'div',
              { class: 'side-out-spec-body' },
              h('div', { class: 'md', html: renderMarkdown(specGoal.doneWhen || '_Done criteria not set._') }),
              specGoal.rules ? h('div', { class: 'md', html: renderMarkdown(`**Rules:** ${specGoal.rules}`) }) : null,
            ),
        h(
          'div',
          { class: 'side-out-note-form' },
          noteInput,
          h('button', { type: 'button', class: 'btn btn-small btn-primary', onClick: () => void addGoalNote(noteInput.value) }, 'Add'),
        ),
        ...visibleNotes.map((n) => {
          const editingThisNote = n.id != null && st.editingNoteId === n.id;
          return h(
            'div',
            { class: 'side-out-note' },
            h(
              'div',
              { class: 'side-out-note-head' },
              h('span', { class: 'faint' }, elapsedLabel(n.at, { ago: true })),
              n.id != null && !editingThisNote
                ? h(
                    'div',
                    { class: 'side-out-note-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'side-out-note-btn',
                        disabled: st.savingGoalField,
                        onClick: () => {
                          noteEditInput.value = n.text ?? '';
                          store.setState({ editingNoteId: n.id });
                          setTimeout(() => noteEditInput.focus?.(), 0);
                        },
                      },
                      'Edit',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'side-out-note-btn is-danger',
                        disabled: st.savingGoalField,
                        onClick: () => confirmDeleteNote(g, n),
                      },
                      'Delete',
                    ),
                  )
                : null,
            ),
            editingThisNote
              ? h(
                  'div',
                  { class: 'side-out-editor' },
                  noteEditInput,
                  h(
                    'div',
                    { class: 'side-out-editor-actions' },
                    h('button', { type: 'button', class: 'btn btn-small btn-primary', disabled: st.savingGoalField, onClick: () => void saveEditedNote(g, n.id) }, st.savingGoalField ? 'Saving…' : 'Save'),
                    h('button', { type: 'button', class: 'btn btn-small', disabled: st.savingGoalField, onClick: () => store.setState({ editingNoteId: null }) }, 'Cancel'),
                  ),
                )
              : h('div', { class: 'md side-out-note-body', html: renderMarkdown(String(n.text ?? '')) }),
          );
        }),
        notes.length > 4
          ? h(
              'button',
              {
                type: 'button',
                class: 'side-out-note-toggle',
                onClick: () => store.setState({ showAllNotes: !st.showAllNotes }),
              },
              st.showAllNotes
                ? 'Show fewer notes'
                : `Show all ${notes.length} notes${totalNotes > notes.length ? ` (${totalNotes} total)` : ''}`,
            )
          : null,
      ),
    ),
  );

  if (savedFocus?.el?.parentNode && doc?.activeElement !== savedFocus.el) {
    savedFocus.el.focus?.();
    if (typeof savedFocus.start === 'number' && typeof savedFocus.end === 'number') {
      savedFocus.el.setSelectionRange?.(savedFocus.start, savedFocus.end);
    }
  }

  mount(
    regions.rightActivity,
    h(
      'section',
      { class: 'activity' },
      h('h3', { class: 'activity-title' }, 'Live Activity Stream'),
      activityItems.length
        ? h(
            'ul',
            { class: 'activity-list' },
            ...activityItems.map((it) =>
              h(
                'li',
                { class: 'activity-item' },
                h('span', { class: ['activity-dot', it.tone !== 'emerald' ? `is-${it.tone}` : ''], 'aria-hidden': 'true' }),
                h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, it.text),
                it.time ? h('span', { class: 'activity-time' }, it.time) : null,
              ),
            ),
          )
        : h('div', { class: 'faint' }, 'Waiting for activity events…'),
    ),
  );
}
