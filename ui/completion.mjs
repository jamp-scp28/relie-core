import { createElement as h, useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { buildSources, currentToken, emptyInput, inputKey, renderSuggestions, suggestions } from '../src/app/input.mjs';
import { listProjects } from '../src/infra/db/projects.mjs';

const EMPTY_SOURCES = { slash: [], at: [] };

function safeProjects(db) {
  if (!db) return [];
  try {
    return listProjects(db);
  } catch {
    return [];
  }
}

/** Skills (`/`) and repos, plugins and projects (`@`) the composers can suggest. */
export function useCompletionSources(api, db) {
  const [sources, setSources] = useState(EMPTY_SOURCES);
  useEffect(() => {
    let cancelled = false;
    const lists = { projects: safeProjects(db) };
    setSources(buildSources(lists));
    // Each list lands on its own: a slow endpoint must not hold back the others.
    for (const name of ['skills', 'links', 'plugins']) {
      if (typeof api?.[name] !== 'function') continue;
      Promise.resolve()
        .then(() => api[name]())
        .then((items) => {
          if (cancelled || !Array.isArray(items)) return;
          lists[name] = items;
          setSources(buildSources(lists));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [api, db]);
  return sources;
}

/**
 * The `/skill` and `@mention` popup for a text field. Call `handleKey` first on each keypress:
 * it returns true when the popup used the key.
 */
export function useCompletion({ text, setText, sources, active }) {
  const [popup, setPopup] = useState({ sel: 0, dismissed: -1 });

  const tokenStart = currentToken(text)?.start ?? -1;
  useEffect(() => {
    setPopup((prev) => ({ sel: 0, dismissed: prev.dismissed === tokenStart ? prev.dismissed : -1 }));
  }, [text, tokenStart]);

  const state = { ...emptyInput(text), ...popup };
  const count = active ? suggestions(state, sources).items.length : 0;

  const handleKey = (input, key) => {
    if (count === 0) return false;
    let name = null;
    if (key.upArrow) name = 'up';
    else if (key.downArrow) name = 'down';
    else if (key.escape) name = 'escape';
    else if (key.tab && !key.shift) name = 'tab';
    else if (key.return && !key.shift && !key.meta) name = 'return';
    if (!name) return false;
    const { state: next } = inputKey(state, '', { name }, sources);
    setPopup({ sel: next.sel, dismissed: next.dismissed });
    if (next.text !== text) setText(next.text);
    return true;
  };

  /** Popup lines that fit in `maxRows`, always including the highlighted one. */
  const lines = (width, maxRows) => {
    if (count === 0 || maxRows < 2) return [];
    const [head, ...items] = renderSuggestions(state, sources, { width });
    const room = maxRows - 1;
    const start = Math.max(0, Math.min(popup.sel - room + 1, items.length - room));
    return [head, ...items.slice(start, start + room)];
  };

  return { handleKey, lines };
}

export function SuggestionList({ lines }) {
  if (lines.length === 0) return null;
  return h(
    Box,
    { flexDirection: 'column', flexShrink: 0 },
    lines.map((line, i) => h(Text, { key: i, wrap: 'truncate-end' }, line)),
  );
}
