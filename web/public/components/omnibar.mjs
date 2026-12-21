/**
 * Omnibar (Ctrl+K): create-first. Type (goal + chat / chat / session for a goal), project, engine,
 * model, effort, loop and title are set with Ctrl+hotkeys, then the message; Enter creates. The draft survives
 * closing and is only cleared after a successful create. Matching goals/sessions are listed under the
 * box so a typed phrase can still jump to existing work.
 *
 * The dialog is built once: re-renders only refresh the chips/header/footer/matches around the inputs,
 * so the title and message inputs are never detached and keep focus and caret while you type.
 */
import { h, mount } from '../lib/h.mjs';
import { applyCompletion, getSuggestions } from '../lib/completions.mjs';
import { handleImagePasteEvent } from '../lib/paste-image.mjs';

export const DRAFT_KEY = 'relie-web-omnibar';
export const TYPE_LABELS = { goal: 'Goal + chat', chat: 'Chat only', session: 'Session for goal' };

function effortChoices(engine) {
  if (engine === 'codex') return [null, 'low', 'medium', 'high', 'xhigh'];
  if (engine === 'claude') return [null, 'low', 'medium', 'high', 'xhigh', 'max'];
  return [];
}

export function emptyDraft() {
  return { type: 'goal', goalId: null, project: null, engine: 'claude', model: null, effort: null, loopId: null, title: '', message: '' };
}

export function loadDraft(storage) {
  try {
    return { ...emptyDraft(), ...(JSON.parse(storage?.getItem(DRAFT_KEY) ?? '{}') ?? {}) };
  } catch {
    return emptyDraft();
  }
}

export function saveDraft(storage, draft) {
  try {
    storage?.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Best effort.
  }
}

/** Cycles `current` through `list` by `delta`, wrapping; unknown values start from the first entry. */
export function cycle(list, current, delta = 1) {
  if (!list.length) return current;
  const idx = list.indexOf(current);
  return list[((idx < 0 ? 0 : idx + delta) % list.length + list.length) % list.length];
}

/** Types available right now: a goal session needs a goal. */
export function typeChoices(goalId) {
  return goalId != null ? ['goal', 'chat', 'session'] : ['goal', 'chat'];
}

/**
 * The API call that creates what the draft describes, or `{error}` when it cannot be sent yet.
 * Mirrors the Ink composer: a goal prompt is `goal: <title>\n<message>` (or `goal: <message>`).
 */
export function buildRequest(draft) {
  const message = String(draft.message ?? '').trim();
  const title = String(draft.title ?? '').trim();
  const pick = { ...(draft.engine ? { engine: draft.engine } : {}), ...(draft.model ? { model: draft.model } : {}) };
  if (draft.effort && effortChoices(draft.engine).includes(draft.effort)) pick.effort = draft.effort;
  if (draft.type === 'session') {
    if (draft.goalId == null) return { error: 'Pick a goal first' };
    return { path: `/api/goals/${draft.goalId}/start`, body: { prompt: message, ...pick } };
  }
  if (!message) return { error: 'Type a message first' };
  const project = draft.project ? { project: draft.project } : {};
  if (draft.type === 'chat') return { path: '/api/sessions', body: { prompt: message, ...pick, ...project } };
  const prompt = title ? `goal: ${title}\n${message}` : `goal: ${message}`;
  return {
    path: '/api/sessions',
    body: { prompt, ...pick, ...project, ...(draft.loopId != null ? { loopId: draft.loopId } : {}) },
  };
}

/**
 * Omnibar hotkeys. Ctrl+T/N/W are reserved by browsers, so "type" is Ctrl+G (goal/chat).
 * Uses `event.code` so it works on any keyboard layout. Shift reverses a cycle.
 */
export const OMNIBAR_KEYS = Object.freeze({
  KeyG: 'type',
  KeyP: 'project',
  KeyE: 'engine',
  KeyM: 'model',
  KeyU: 'effort',
  KeyL: 'loop',
  KeyD: 'title',
  KeyI: 'message',
});

/** Resolves a Ctrl+key press inside the omnibar to a field action, or null. */
export function resolveOmnibarKey(event) {
  if (!(event?.ctrlKey || event?.metaKey) || event.altKey) return null;
  const code = String(event.code ?? '');
  const delta = event.shiftKey ? -1 : 1;
  if (OMNIBAR_KEYS[code]) return { field: OMNIBAR_KEYS[code], delta };
  if (code === 'ArrowDown' || event.key === 'ArrowDown') return { field: 'match', delta: 1 };
  if (code === 'ArrowUp' || event.key === 'ArrowUp') return { field: 'match', delta: -1 };
  return null;
}

/**
 * Copy for the inline composer: what you are about to start (eyebrow, headline, one line of intent),
 * the prompt placeholder and the primary action label. `side` = a side session attached to a parent.
 */
export function heroCopy(draft, goal, side = false) {
  const project = goal?.project ?? draft?.project ?? null;
  if (side) {
    return {
      eyebrow: ['Side question', goal ? `Goal #${goal.id}` : null, project],
      title: goal?.title || 'Ask on the side',
      line: 'Ask something on the side without derailing the main session.',
      placeholder: 'What do you want to check?',
      action: 'Attach session',
    };
  }
  if (draft?.type === 'session') {
    return {
      eyebrow: ['New session', goal ? `Goal #${goal.id}` : null, project],
      title: goal?.title || 'Pick a goal first',
      line: 'Tell it the next move. The session starts with this goal’s context already loaded.',
      placeholder: 'What should this session get done?',
      action: 'Start session',
    };
  }
  if (draft?.type === 'chat') {
    return {
      eyebrow: ['New chat', project],
      title: 'What’s on your mind?',
      line: 'Think it through out loud. No goal, no plan, just a conversation.',
      placeholder: 'Ask anything…',
      action: 'Start chat',
    };
  }
  return {
    eyebrow: ['New goal', project],
    title: 'Start something worth finishing.',
    line: 'Describe the outcome you want. Relie turns it into a goal and gets it moving.',
    placeholder: 'What outcome are you after?',
    action: 'Create goal',
  };
}

/**
 * Mounts the omnibar overlay into `host` once; call `render(ctx)` whenever state changes.
 * ctx: { open, draft, goals, projects, models, loops, matches, matchIndex, sending, error, selectedGoalId }
 * handlers: { onDraft(patch), onSubmit(), onClose(), onOpenMatch(item), onMatchIndex(i) }
 */
export function createOmnibar(host, handlers) {
  let ctx = null;
  let wasOpen = false;
  let sources = { slash: [], at: [] };
  let completionSel = 0;
  let completionDismissedStart = -1;

  const title = h('input', {
    class: 'omni-title',
    placeholder: 'Goal title (optional)   Ctrl+D',
    onInput: (e) => handlers.onDraft({ title: e.target.value }),
  });
  const message = h('textarea', {
    class: 'omni-message',
    rows: 4,
    placeholder: 'What should it do?   Enter to create · Shift+Enter newline · / skills · @ mentions',
    onInput: (e) => {
      handlers.onDraft({ message: e.target.value });
      completionSel = 0;
      const tok = currentCompletion().token;
      if (!tok || tok.start !== completionDismissedStart) completionDismissedStart = -1;
      renderCompletions();
    },
    onKeyup: (ev) => {
      if (ev?.key === 'ArrowLeft' || ev?.key === 'ArrowRight' || ev?.key === 'Home' || ev?.key === 'End') renderCompletions();
    },
    onClick: () => renderCompletions(),
    onPaste: (ev) => {
      handleImagePasteEvent(ev, {
        input: message,
        onStart: () => {
          completionSel = 0;
          completionDismissedStart = -1;
          renderCompletions();
        },
        onUploaded: () => {
          handlers.onDraft({ message: String(message.value ?? '') });
          completionSel = 0;
          renderCompletions();
        },
        onError: (err) => handlers.onPasteError?.(err?.message ?? String(err)),
      });
    },
  });
  const headEl = h('div', { class: 'omni-head' });
  const parent = h('select', { class: 'omni-parent', 'aria-label': 'Parent session', onChange: (e) => handlers.onParent(e.target.value) });
  const attach = h('label', { class: 'omni-attach' }, 'Attach to', parent);
  const chipsEl = h('div', { class: 'omni-chips' });
  const completionsEl = h('div', { class: 'omni-completions', role: 'listbox' });
  const errorEl = h('div', { class: 'omni-error' });
  const footEl = h('div', { class: 'omni-foot' });
  const matchesEl = h('div', { class: 'omni-matches' });
  // Inline (workspace) composer only: a hero with the Relie mark and what you are about to start, and a key-hint line.
  // The mark is built once so its halo and ribbon keep animating while you type; only the text is re-mounted.
  const heroMark = h(
    'div',
    { class: 'omni-hero-mark', 'aria-hidden': 'true' },
    h('span', { class: 'omni-hero-halo' }),
    h('span', { class: 'omni-hero-orbit' }),
    h('img', { class: 'omni-hero-logo', src: './icons/logo.svg', alt: '', width: 76, height: 76, draggable: 'false' }),
  );
  const heroText = h('div', { class: 'omni-hero-text' });
  const heroEl = h('div', { class: 'omni-hero' }, heroMark, heroText);
  const hintsEl = h('div', { class: 'omni-hints' });
  // The prompt is the centrepiece: settings and the primary action live in a tray at the bottom of the same card.
  const trayEl = h('div', { class: 'omni-tray' }, chipsEl, footEl);
  const cardEl = h('div', { class: 'omni-card' }, title, message, completionsEl, trayEl);
  const dialog = h('div', { class: 'omnibar', role: 'dialog', 'aria-label': 'New goal or chat' }, heroEl, headEl, attach, cardEl, errorEl, hintsEl, matchesEl);
  const overlay = h('div', { class: 'palette-overlay', style: { display: 'none' } }, dialog);
  overlay.addEventListener?.('mousedown', (e) => {
    if (!ctx?.inline && e.target === overlay) handlers.onClose();
  });
  mount(host, overlay);

  const focusTarget = () => (ctx?.draft?.type === 'goal' && !ctx.draft.title && !ctx.draft.message ? title : message);
  const keepFocus = () => {
    // Clicking a chip or button must not steal focus from the text you are typing.
    const doc = globalThis.document;
    if (doc?.activeElement !== title && doc?.activeElement !== message) message.focus?.();
  };

  const getCaret = () =>
    typeof message.selectionStart === 'number' ? message.selectionStart : String(message.value ?? '').length;
  const currentCompletion = () =>
    getSuggestions(String(message.value ?? ''), getCaret(), sources, { dismissedStart: completionDismissedStart });

  const renderCompletions = () => {
    if (!ctx || !ctx.open) return;
    const { token, items } = currentCompletion();
    if (!token || items.length === 0) {
      completionsEl.replaceChildren?.();
      return;
    }
    if (completionSel >= items.length) completionSel = 0;
    if (completionSel < 0) completionSel = items.length - 1;
    const label = token.trigger === '/' ? 'Skills' : 'Mentions (plugins, repos, projects)';
    mount(
      completionsEl,
      h(
        'div',
        { class: 'omni-completions-panel' },
        h(
          'div',
          { class: 'omni-completions-head' },
          h('span', { class: 'omni-completions-title' }, label),
          h('span', { class: 'omni-completions-hint' }, '↑/↓ pick · Tab/Enter insert · Esc close'),
        ),
        h(
          'div',
          { class: 'omni-completions-list' },
          ...items.map((item, idx) =>
            h(
              'button',
              {
                type: 'button',
                role: 'option',
                'aria-selected': idx === completionSel ? 'true' : 'false',
                class: ['omni-completion-item', idx === completionSel ? 'is-selected' : ''],
                onMousedown: (ev) => ev?.preventDefault?.(),
                onClick: () => acceptCompletion(idx),
              },
              h('span', { class: 'omni-completion-name' }, `${token.trigger}${item.name}`),
              item.hint ? h('span', { class: 'omni-completion-desc' }, item.hint) : null,
            ),
          ),
        ),
      ),
    );
  };

  const acceptCompletion = (index = completionSel) => {
    const { token, items } = currentCompletion();
    if (!token || items.length === 0) return false;
    const picked = items[Math.max(0, Math.min(items.length - 1, index))];
    if (!picked) return false;
    const { text, caret } = applyCompletion(String(message.value ?? ''), token, picked);
    message.value = text;
    message.setAttribute?.('value', text);
    if (typeof message.setSelectionRange === 'function') {
      try {
        message.setSelectionRange(caret, caret);
      } catch {
        // Ignore on non-selectable mocks.
      }
    } else {
      message.selectionStart = caret;
      message.selectionEnd = caret;
    }
    completionSel = 0;
    completionDismissedStart = -1;
    renderCompletions();
    handlers.onDraft({ message: text });
    message.focus?.();
    return true;
  };

  const onKey = (e) => {
    if (!ctx?.open) return;
    const { token, items } = currentCompletion();
    const popupOpen = Boolean(token && items.length > 0);
    if (popupOpen) {
      if (e.key === 'ArrowDown' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        completionSel = (completionSel + 1) % items.length;
        renderCompletions();
        return;
      }
      if (e.key === 'ArrowUp' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        completionSel = (completionSel - 1 + items.length) % items.length;
        renderCompletions();
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        e.stopPropagation?.();
        acceptCompletion(completionSel);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation?.();
        completionDismissedStart = token.start;
        renderCompletions();
        return;
      }
    }
    const act = resolveOmnibarKey(e);
    if (act) {
      e.preventDefault();
      e.stopPropagation?.();
      applyField(act);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      handlers.onClose();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // Ctrl+Enter on a highlighted match opens it; otherwise Enter creates.
      if ((e.ctrlKey || e.metaKey) && (ctx.matchIndex ?? -1) >= 0 && ctx.matches?.[ctx.matchIndex]) {
        handlers.onOpenMatch(ctx.matches[ctx.matchIndex]);
        return;
      }
      if (e.target === title && ctx.draft.type === 'goal' && !String(ctx.draft.message ?? '').trim()) {
        message.focus?.();
        return;
      }
      handlers.onSubmit();
    }
  };
  title.addEventListener?.('keydown', onKey);
  message.addEventListener?.('keydown', onKey);

  const options = () => {
    const d = ctx.draft;
    const models = ctx.models ?? {};
    // `/api/models` also carries metadata keys (e.g. `agyRefreshedAt`); engines are the array-valued ones.
    const listed = Object.keys(models).filter((k) => Array.isArray(models[k]));
    const engines = listed.length ? listed : ['claude', 'agy', 'codex', 'deepseek'];
    const modelIds = [null, ...(Array.isArray(models[d.engine]) ? models[d.engine] : []).map((m) => m.id ?? m)];
    return {
      type: typeChoices(d.goalId ?? ctx.selectedGoalId ?? null),
      project: [null, ...(ctx.projects ?? [])],
      engine: engines,
      model: modelIds,
      loop: [null, ...(ctx.loops ?? []).map((l) => l.id)],
    };
  };

  function applyField({ field, delta }) {
    const d = ctx.draft;
    const opts = options();
    if (field === 'title') {
      if (d.type !== 'goal') handlers.onDraft({ type: 'goal' });
      title.focus?.();
    } else if (field === 'message') {
      message.focus?.();
    } else if (field === 'type') {
      const next = cycle(opts.type, d.type, delta);
      handlers.onDraft({ type: next, ...(next === 'session' && d.goalId == null ? { goalId: ctx.selectedGoalId } : {}) });
    } else if (field === 'project') {
      if (d.type !== 'session') handlers.onDraft({ project: cycle(opts.project, d.project, delta) });
    } else if (field === 'engine') {
      handlers.onDraft({ engine: cycle(opts.engine, d.engine, delta), model: null, effort: null });
    } else if (field === 'model') {
      handlers.onDraft({ model: cycle(opts.model, d.model, delta) });
    } else if (field === 'effort') {
      const choices = effortChoices(d.engine);
      if (choices.length) handlers.onDraft({ effort: cycle(choices, d.effort ?? null, delta) });
    } else if (field === 'loop') {
      handlers.onDraft({ type: 'goal', loopId: cycle(opts.loop, d.loopId, delta) });
    } else if (field === 'match') {
      const n = ctx.matches?.length ?? 0;
      if (n) handlers.onMatchIndex(((ctx.matchIndex ?? -1) + delta + n) % n);
    }
  }

  const chip = (label, value, keyLabel, field, enabled = true) =>
    h(
      'button',
      {
        type: 'button',
        tabindex: -1,
        class: ['omni-chip', enabled ? '' : 'is-disabled'],
        title: `${label}: click or ${keyLabel} (Shift or right-click reverses)`,
        disabled: !enabled,
        onMousedown: (e) => e.preventDefault(),
        onClick: (e) => { applyField({ field, delta: e.shiftKey ? -1 : 1 }); keepFocus(); },
        onContextmenu: (e) => { e.preventDefault(); applyField({ field, delta: -1 }); keepFocus(); },
      },
      h('span', { class: 'omni-chip-label' }, label),
      h('span', { class: 'omni-chip-value' }, value),
      h('kbd', null, keyLabel),
    );
  const button = (label, cls, onClick, keyLabel) =>
    h('button', { type: 'button', tabindex: -1, class: `btn ${cls}`, onMousedown: (e) => e.preventDefault(), onClick }, label, keyLabel ? h('kbd', null, keyLabel) : null);

  function render(next) {
    ctx = next;
    if (next.completionSources) {
      sources = { slash: next.completionSources.slash ?? [], at: next.completionSources.at ?? [] };
    }
    overlay.className = ctx.inline ? 'omni-inline' : 'palette-overlay';
    dialog.setAttribute('role', ctx.inline ? 'region' : 'dialog');
    overlay.style.display = ctx.open ? '' : 'none';
    if (!ctx.open) {
      wasOpen = false;
      completionSel = 0;
      completionDismissedStart = -1;
      completionsEl.replaceChildren?.();
      return;
    }
    const d = ctx.draft;
    // Only write the inputs when the draft changed from outside (e.g. cleared after create), never while typing.
    if (title.value !== (d.title ?? '')) title.value = d.title ?? '';
    if (message.value !== (d.message ?? '')) message.value = d.message ?? '';
    title.style.display = d.type === 'goal' ? '' : 'none';

    const goal = d.type === 'session' ? (ctx.goals ?? []).find((g) => g.id === (d.goalId ?? ctx.selectedGoalId)) : null;
    const loop = (ctx.loops ?? []).find((l) => l.id === d.loopId);
    const models = Array.isArray(ctx.models?.[d.engine]) ? ctx.models[d.engine] : [];
    const modelLabel = d.model ? (models.find((m) => (m.id ?? m) === d.model)?.label ?? d.model) : 'default';
    const side = Boolean(ctx.parents) && d.type === 'session';
    attach.hidden = !side;
    if (side) {
      parent.replaceChildren(...ctx.parents.map((p) => h('option', { value: p.id }, p.title)));
      parent.value = ctx.parentId;
    }
    const heading = side ? 'Side question · ' + (goal?.shortTitle || goal?.title || '')
      : d.type === 'session' ? `New session for #${goal?.id ?? '?'} ${goal?.title ?? ''}`
      : d.type === 'chat' ? 'New chat' : 'New goal + chat';
    const hasDraft = Boolean(String(d.message ?? '').trim() || String(d.title ?? '').trim());

    dialog.setAttribute('aria-label', heading);
    dialog.className = ['omnibar', ctx.sending ? 'is-sending' : '', `is-${d.type}`].filter(Boolean).join(' ');
    const copy = heroCopy(d, goal, side);
    const placeholder = ctx.inline ? copy.placeholder : 'What should it do?   Enter to create · Shift+Enter newline · / skills · @ mentions';
    if (message.placeholder !== placeholder) message.placeholder = placeholder;
    if (ctx.inline) {
      mount(
        heroText,
        h(
          'div',
          null,
          h(
            'div',
            { class: 'omni-eyebrow' },
            ...copy.eyebrow.filter(Boolean).map((part, i) => h('span', { class: i === 0 ? 'omni-eyebrow-lead' : '' }, part)),
            hasDraft
              ? h(
                  'button',
                  {
                    type: 'button',
                    tabindex: -1,
                    class: 'omni-draft-chip',
                    title: 'Clear draft',
                    onMousedown: (e) => e.preventDefault(),
                    onClick: () => { handlers.onDraft({ title: '', message: '' }); keepFocus(); },
                  },
                  'draft kept',
                  h('span', { class: 'omni-draft-x', 'aria-hidden': 'true' }, '×'),
                )
              : null,
          ),
          h('h2', { class: 'omni-hero-title' }, copy.title),
          h('p', { class: 'omni-hero-line' }, copy.line),
        ),
      );
      mount(
        hintsEl,
        h(
          'div',
          { class: 'omni-hints-row' },
          ...[['Enter', copy.action.toLowerCase()], ['Shift+Enter', 'new line'], ['/', 'skills'], ['@', 'mentions']].map(([k, label]) =>
            h('span', { class: 'omni-hint' }, h('kbd', null, k), label),
          ),
          // Close lives here (not in the tray) so the settings fit on one line; it is still clickable.
          h(
            'button',
            { type: 'button', tabindex: -1, class: 'omni-hint omni-hint-close', onMousedown: (e) => e.preventDefault(), onClick: () => handlers.onClose() },
            h('kbd', null, 'Esc'),
            'close · draft is kept',
          ),
        ),
      );
    }
    mount(headEl, h('div', { class: 'omni-head-row' }, h('span', { class: 'omni-heading' }, heading), hasDraft ? h('span', { class: 'chip' }, 'draft kept') : null, h('span', { class: 'faint' }, 'Esc closes · draft is kept')));
    mount(
      chipsEl,
      h(
        'div',
        { class: 'omni-chip-row' },
        chip('Type', TYPE_LABELS[d.type] ?? d.type, 'Ctrl+G', 'type'),
        chip('Project', d.type === 'session' ? (goal?.project ?? '—') : (d.project ?? 'none'), 'Ctrl+P', 'project', d.type !== 'session'),
        chip('Engine', d.engine, 'Ctrl+E', 'engine'),
        chip('Model', modelLabel, 'Ctrl+M', 'model'),
        effortChoices(d.engine).length > 0 && chip('Effort', d.effort || 'default', 'Ctrl+U', 'effort'),
        (!ctx.inline || d.type === 'goal') && chip('Loop', loop?.name ?? 'none', 'Ctrl+L', 'loop', d.type === 'goal'),
      ),
    );
    mount(errorEl, h('span', null, ctx.error ?? ''));
    mount(
      footEl,
      h(
        'div',
        { class: 'omni-foot-row' },
        hasDraft ? button('Clear draft', 'omni-btn-clear', () => { handlers.onDraft({ title: '', message: '' }); keepFocus(); }) : null,
        button('Close', 'omni-btn-close', () => handlers.onClose(), 'Esc'),
        button(ctx.sending ? 'Starting…' : copy.action, 'btn-primary', () => handlers.onSubmit(), 'Enter'),
      ),
    );
    matchesEl.style.display = ctx.matches?.length ? '' : 'none';
    mount(
      matchesEl,
      h(
        'div',
        null,
        h('div', { class: 'card-title' }, 'Or jump to existing work  ·  Ctrl+↑/↓ select · Ctrl+Enter open'),
        ...(ctx.matches ?? []).map((it, i) =>
          h(
            'button',
            { type: 'button', tabindex: -1, class: ['list-item', i === ctx.matchIndex ? 'is-active' : ''], onMousedown: (e) => e.preventDefault(), onClick: () => handlers.onOpenMatch(it) },
            h('span', { class: 'li-title' }, `${it.kind === 'goal' ? '◎' : '○'} ${it.label}`),
            h('span', { class: 'badge' }, `${it.kind} · ${it.hint ?? ''}`),
          ),
        ),
      ),
    );
    if (!wasOpen) {
      wasOpen = true;
      setTimeout(() => focusTarget().focus?.(), 0);
    }
    renderCompletions();
  }

  return {
    render,
    focus: () => setTimeout(() => focusTarget().focus?.(), 0),
    elements: { title, message, overlay, completions: completionsEl },
  };
}
