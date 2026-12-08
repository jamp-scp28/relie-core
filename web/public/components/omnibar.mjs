/**
 * Omnibar (Ctrl+K): create-first. Type (goal + chat / chat / session for a goal), project, engine,
 * model, loop and title are set with Alt+hotkeys (same letters as the Ink cockpit composer), then the
 * message; Enter creates. The draft survives closing and is only cleared after a successful create.
 * Matching goals/sessions are listed under the box so a typed phrase can still jump to existing work.
 */
import { h, mount } from '../lib/h.mjs';

export const DRAFT_KEY = 'relie-web-omnibar';
export const TYPE_LABELS = { goal: 'Goal + chat', chat: 'Chat only', session: 'Session for goal' };

export function emptyDraft() {
  return { type: 'goal', goalId: null, project: null, engine: 'claude', model: null, loopId: null, title: '', message: '' };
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

/** Resolves an Alt+key press to a draft field action, or null. Shift reverses the cycle. */
export function resolveOmnibarKey(event) {
  if (!event?.altKey || event.ctrlKey || event.metaKey) return null;
  const code = String(event.code ?? '');
  const letter = code.startsWith('Key') ? code.slice(3).toLowerCase() : String(event.key ?? '').toLowerCase();
  const delta = event.shiftKey ? -1 : 1;
  const map = { t: 'type', p: 'project', e: 'engine', m: 'model', l: 'loop', d: 'title', i: 'message' };
  if (map[letter]) return { field: map[letter], delta };
  if (code === 'ArrowDown' || event.key === 'ArrowDown') return { field: 'match', delta: 1 };
  if (code === 'ArrowUp' || event.key === 'ArrowUp') return { field: 'match', delta: -1 };
  if (event.key === 'Enter') return { field: 'open-match', delta: 0 };
  return null;
}

/**
 * Mounts the omnibar overlay into `host`. Inputs are created once so typing and the caret survive
 * re-renders; call `render(ctx)` whenever options change.
 * ctx: { open, draft, goals, projects, models, loops, matches, matchIndex, sending, error, selectedGoalId }
 * handlers: { onDraft(patch), onSubmit(), onClose(), onOpenMatch(item), onMatchIndex(i) }
 */
export function createOmnibar(host, handlers) {
  let ctx = null;
  const title = h('input', {
    class: 'omni-title',
    placeholder: 'Goal title (optional)   Alt+D',
    onInput: (e) => handlers.onDraft({ title: e.target.value }),
  });
  const message = h('textarea', {
    class: 'omni-message',
    rows: 4,
    placeholder: 'What should it do?   Enter to create · Shift+Enter newline · Esc keeps the draft',
    onInput: (e) => handlers.onDraft({ message: e.target.value }),
  });

  const onKey = (e) => {
    if (!ctx?.open) return;
    const act = resolveOmnibarKey(e);
    if (act) {
      e.preventDefault();
      applyField(act);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      handlers.onClose();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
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
    const engines = listed.length ? listed : ['claude', 'agy', 'deepseek'];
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
      setTimeout(() => title.focus?.(), 0);
    } else if (field === 'message') {
      message.focus?.();
    } else if (field === 'type') {
      const next = cycle(opts.type, d.type, delta);
      handlers.onDraft({ type: next, ...(next === 'session' && d.goalId == null ? { goalId: ctx.selectedGoalId } : {}) });
    } else if (field === 'project') {
      if (d.type !== 'session') handlers.onDraft({ project: cycle(opts.project, d.project, delta) });
    } else if (field === 'engine') {
      handlers.onDraft({ engine: cycle(opts.engine, d.engine, delta), model: null });
    } else if (field === 'model') {
      handlers.onDraft({ model: cycle(opts.model, d.model, delta) });
    } else if (field === 'loop') {
      handlers.onDraft({ type: 'goal', loopId: cycle(opts.loop, d.loopId, delta) });
    } else if (field === 'match') {
      const n = ctx.matches?.length ?? 0;
      if (n) handlers.onMatchIndex(((ctx.matchIndex ?? -1) + delta + n) % n);
    } else if (field === 'open-match') {
      const item = ctx.matches?.[ctx.matchIndex ?? -1];
      if (item) handlers.onOpenMatch(item);
    }
  }

  const chip = (label, value, key, field, enabled = true) =>
    h(
      'button',
      {
        type: 'button',
        class: ['omni-chip', enabled ? '' : 'is-disabled'],
        title: `${label}: click or Alt+${key} (Shift reverses)`,
        disabled: !enabled,
        onClick: (e) => applyField({ field, delta: e.shiftKey ? -1 : 1 }),
        onContextmenu: (e) => { e.preventDefault(); applyField({ field, delta: -1 }); },
      },
      h('span', { class: 'omni-chip-label' }, label),
      h('span', { class: 'omni-chip-value' }, value),
      h('kbd', null, `Alt+${key.toUpperCase()}`),
    );

  function render(next) {
    ctx = next;
    if (!ctx.open) {
      mount(host, h('div', null));
      return;
    }
    const d = ctx.draft;
    if (title.value !== (d.title ?? '')) title.value = d.title ?? '';
    if (message.value !== (d.message ?? '')) message.value = d.message ?? '';
    const goal = d.type === 'session' ? (ctx.goals ?? []).find((g) => g.id === (d.goalId ?? ctx.selectedGoalId)) : null;
    const loop = (ctx.loops ?? []).find((l) => l.id === d.loopId);
    const models = Array.isArray(ctx.models?.[d.engine]) ? ctx.models[d.engine] : [];
    const modelLabel = d.model ? (models.find((m) => (m.id ?? m) === d.model)?.label ?? d.model) : 'default';
    const heading = d.type === 'session' ? `New session for #${goal?.id ?? '?'} ${goal?.title ?? ''}` : d.type === 'chat' ? 'New chat' : 'New goal + chat';
    const hasDraft = Boolean(String(d.message ?? '').trim() || String(d.title ?? '').trim());

    mount(
      host,
      h(
        'div',
        { class: 'palette-overlay', onClick: (e) => { if (e.target === e.currentTarget) handlers.onClose(); } },
        h(
          'div',
          { class: 'omnibar', role: 'dialog', 'aria-label': 'New session' },
          h('div', { class: 'omni-head' }, h('span', { class: 'omni-heading' }, heading), hasDraft ? h('span', { class: 'chip' }, 'draft kept') : null, h('span', { class: 'faint' }, 'Ctrl+P jumps to existing work')),
          h(
            'div',
            { class: 'omni-chips' },
            chip('Type', TYPE_LABELS[d.type] ?? d.type, 't', 'type'),
            chip('Project', d.type === 'session' ? (goal?.project ?? '—') : (d.project ?? 'none'), 'p', 'project', d.type !== 'session'),
            chip('Engine', d.engine, 'e', 'engine'),
            chip('Model', modelLabel, 'm', 'model'),
            chip('Loop', loop?.name ?? 'none', 'l', 'loop', d.type === 'goal'),
          ),
          d.type === 'goal' ? title : null,
          message,
          ctx.error ? h('div', { class: 'omni-error' }, ctx.error) : null,
          h(
            'div',
            { class: 'omni-foot' },
            h('button', { type: 'button', class: 'btn btn-primary', disabled: ctx.sending, onClick: () => handlers.onSubmit() }, ctx.sending ? 'Creating…' : d.type === 'chat' ? 'Start chat' : d.type === 'session' ? 'Start session' : 'Create goal', h('kbd', null, 'Enter')),
            h('button', { type: 'button', class: 'btn', onClick: () => handlers.onClose() }, 'Close', h('kbd', null, 'Esc')),
            hasDraft ? h('button', { type: 'button', class: 'btn', onClick: () => handlers.onDraft({ title: '', message: '' }) }, 'Clear draft') : null,
          ),
          ctx.matches?.length
            ? h(
                'div',
                { class: 'omni-matches' },
                h('div', { class: 'card-title' }, 'Or jump to existing work  ·  Alt+↑/↓ · Alt+Enter'),
                ...ctx.matches.map((it, i) =>
                  h(
                    'button',
                    { type: 'button', class: ['list-item', i === ctx.matchIndex ? 'is-active' : ''], onClick: () => handlers.onOpenMatch(it) },
                    h('span', { class: 'li-title' }, `${it.kind === 'goal' ? '◎' : '○'} ${it.label}`),
                    h('span', { class: 'badge' }, `${it.kind} · ${it.hint ?? ''}`),
                  ),
                ),
              )
            : null,
        ),
      ),
    );
  }

  return {
    render,
    focus: () => setTimeout(() => (ctx?.draft?.type === 'goal' && !ctx.draft.title && !ctx.draft.message ? title : message).focus?.(), 0),
    elements: { title, message },
  };
}
