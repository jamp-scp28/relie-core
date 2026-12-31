/**
 * Relie Island hands inside the cockpit: applies `island` SSE actions pushed by
 * the server (see web/server/island-hands.mjs, surface 'ui').
 *
 * Typing is visible on purpose: text appears progressively in the open session
 * chat or in the composer, so the user sees what the Island does for them.
 */
const TYPE_TOTAL_MS = 1200;
const TYPE_STEP_MS = 20;

export function createIslandActions({
  doc, win = globalThis, store, selectGoal, openSession, openOmnibar, updateDraft, submitOmnibar, back, toast,
  studyDefault = null,
}) {
  let typing = null;

  const cancelTyping = () => {
    if (typing) win.clearTimeout?.(typing);
    typing = null;
  };

  /** Calls `write(prefix)` with growing prefixes of `text`, then `done()`. */
  const typeOut = (text, write, done) => {
    cancelTyping();
    const steps = Math.max(1, Math.floor(TYPE_TOTAL_MS / TYPE_STEP_MS));
    const chunk = Math.max(1, Math.ceil(text.length / steps));
    let at = 0;
    const step = () => {
      at = Math.min(text.length, at + chunk);
      write(text.slice(0, at));
      if (at < text.length) typing = win.setTimeout(step, TYPE_STEP_MS);
      else {
        typing = null;
        done();
      }
    };
    step();
  };

  const chatInput = () => doc?.querySelector?.('.chat-modal-input') ?? null;

  const typeInChat = (input, text, submit) => {
    input.focus?.();
    typeOut(text, (value) => {
      input.value = value;
      const InputEvent = win.Event ?? globalThis.Event;
      if (InputEvent) input.dispatchEvent?.(new InputEvent('input', { bubbles: true }));
    }, () => {
      if (submit) doc.querySelector?.('.chat-modal-send')?.click?.();
    });
  };

  const typeInComposer = (text, submit) => {
    if (!store.getState().omniOpen) openOmnibar();
    typeOut(text, (message) => updateDraft({ message }), () => {
      if (submit) void submitOmnibar();
    });
  };

  function handle(action) {
    switch (action?.type) {
      case 'focus_goal': {
        const id = Number(action.goalId);
        if (!Number.isInteger(id)) return;
        selectGoal(id, { focus: 'right' });
        // Same goal with a chat open still shows the chat; step back to the goal itself.
        if (store.getState().study?.view === 'chat' && studyDefault) store.setState({ study: { ...studyDefault } });
        toast?.(`Island: goal #${id}`);
        return;
      }
      case 'open_session':
        if (typeof action.sessionId === 'string' && action.sessionId) openSession(action.sessionId);
        return;
      case 'open_composer': {
        const kind = action.kind;
        if (kind === 'session' && Number.isInteger(action.goalId)) openOmnibar({ goalId: action.goalId });
        else if (kind === 'goal' || kind === 'chat') {
          openOmnibar({ type: kind, ...(typeof action.project === 'string' ? { project: action.project } : {}) });
        }
        return;
      }
      case 'type': {
        const text = typeof action.text === 'string' ? action.text : '';
        if (!text) return;
        const st = store.getState();
        const input = action.target !== 'composer' && st.study?.view === 'chat' && !st.omniOpen ? chatInput() : null;
        if (input) typeInChat(input, text, action.submit === true);
        else if (action.target !== 'chat') typeInComposer(text, action.submit === true);
        return;
      }
      case 'back':
        cancelTyping();
        back();
        return;
      default:
    }
  }
  /** Stops in-flight typing when the cockpit is torn down. */
  handle.cancel = cancelTyping;
  return handle;
}
