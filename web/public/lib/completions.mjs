/**
 * Browser-side `/skill` (or `\skill`) and `@mention` (plugins, repos/links, projects) completion
 * helper for the web chat composer. Mirrors `src/app/input.mjs` without Node/terminal dependencies.
 */

export const MAX_SUGGESTIONS = 8;

function firstSentence(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  const cut = s.search(/[.!?](\s|$)/);
  return cut > 0 ? s.slice(0, cut + 1) : s;
}

/**
 * Extracts the active `/`, `\`, or `@` token immediately before `caret` (defaults to end of `text`).
 * Windows drive paths like `C:\Users\...` do not trigger because `\` is not preceded by start/whitespace.
 */
export function currentToken(text, caret = null) {
  const full = String(text ?? '');
  const end = typeof caret === 'number' && caret >= 0 && caret <= full.length ? caret : full.length;
  const before = full.slice(0, end);
  const m = /(^|\s)([/\\@])([^\s/\\@]*)$/.exec(before);
  if (!m) return null;
  const start = m.index + m[1].length;
  const rawTrigger = m[2];
  return {
    trigger: rawTrigger === '\\' ? '/' : rawTrigger,
    rawTrigger,
    query: m[3],
    start,
    end,
  };
}

/**
 * Scores `name` against `query`: prefix > word-start > substring > subsequence.
 * Returns -1 when it does not match at all.
 */
export function fuzzyScore(query, name) {
  const q = String(query ?? '').toLowerCase();
  const n = String(name ?? '').toLowerCase();
  if (!q) return 1;
  if (n.startsWith(q)) return 1000 - n.length;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordIdx = n.search(new RegExp(`[-_ .]${escaped}`));
  if (wordIdx >= 0) return 700 - wordIdx;
  const sub = n.indexOf(q);
  if (sub >= 0) return 500 - sub;
  let i = 0;
  for (const ch of n) {
    if (ch === q[i]) i += 1;
    if (i === q.length) return 100 - n.length;
  }
  return -1;
}

/** Builds `{ slash, at }` completion sources from `/api/skills`, `/api/links`, `/api/plugins`, `/api/projects`. */
export function buildCompletionSources({ skills = [], links = [], plugins = [], projects = [] } = {}) {
  const slash = (Array.isArray(skills) ? skills : [])
    .filter((s) => s?.name && !s.userOnly)
    .map((s) => ({
      name: String(s.name),
      hint: firstSentence(s.description),
      kind: 'skill',
    }));

  const at = [
    ...(Array.isArray(plugins) ? plugins : [])
      .filter((p) => (p?.mention || p?.name) && p.enabled !== false)
      .map((p) => ({
        name: String(p.mention ?? p.name).replace(/^@/, ''),
        hint: `plugin · ${p.name ?? p.mention}`,
        kind: 'plugin',
      })),
    ...(Array.isArray(links) ? links : [])
      .filter((l) => l?.name)
      .map((l) => ({
        name: String(l.name),
        hint: l.path ? `repo · ${l.path}` : 'repo',
        kind: 'repo',
      })),
    ...(Array.isArray(projects) ? projects : [])
      .map((p) => (typeof p === 'string' ? p : p?.name))
      .filter(Boolean)
      .map((name) => ({
        name: String(name),
        hint: 'project',
        kind: 'project',
      })),
  ];

  return { slash, at };
}

/**
 * Returns `{ token, items }` for the active completion token at `caret`, or `{ token: null, items: [] }`
 * when no token is active or the token at `dismissedStart` was dismissed with Esc.
 */
export function getSuggestions(text, caret, sources = {}, { dismissedStart = -1, limit = MAX_SUGGESTIONS } = {}) {
  const token = currentToken(text, caret);
  if (!token || token.start === dismissedStart) return { token: null, items: [] };
  const pool = token.trigger === '/' ? (sources.slash ?? []) : (sources.at ?? []);
  const seen = new Set();
  const items = pool
    .map((it) => ({ ...it, score: fuzzyScore(token.query, it.name) }))
    .filter((it) => {
      if (it.score < 0) return false;
      const key = it.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
  return { token, items };
}

/**
 * Replaces `token` in `text` with `${token.trigger}${item.name} ` and returns `{ text, caret }`.
 */
export function applyCompletion(text, token, item) {
  const full = String(text ?? '');
  if (!token || !item?.name) return { text: full, caret: full.length };
  const before = full.slice(0, token.start);
  const after = full.slice(token.end);
  const insert = `${token.trigger}${item.name}`;
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const nextText = `${before}${insert}${needsSpace ? ' ' : ''}${after}`;
  const nextCaret = before.length + insert.length + (needsSpace ? 1 : 0);
  return { text: nextText, caret: nextCaret };
}
