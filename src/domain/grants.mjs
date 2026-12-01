/**
 * Folder grant resolution for standalone sessions.
 * Ported from `mentions` (relie/server/src/domain/agents.rs) and
 * `start_turn` grant logic (relie/server/src/app/sessions.rs).
 */

const ALNUM_RE = /[\p{L}\p{N}]/u;
const MENTION_CHAR_RE = /^[a-zA-Z0-9-]$/;

/**
 * Extracts `@name` mentions from `prompt` (lowercase, in order, no repeats).
 * Skips email addresses such as `ana@mail.com`.
 */
export function mentions(prompt) {
  const text = String(prompt ?? '');
  const out = [];
  const seen = new Set();

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '@') continue;
    if (i > 0 && ALNUM_RE.test(text[i - 1])) continue;

    let end = i + 1;
    while (end < text.length && MENTION_CHAR_RE.test(text[end])) {
      end += 1;
    }
    const name = text.slice(i + 1, end).replace(/-+$/, '').toLowerCase();
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }

  return out;
}

function addUniqueLink(linked, seenNames, link) {
  if (!link || !link.name || !link.path) return;
  const key = String(link.name).toLowerCase();
  if (seenNames.has(key)) return;
  seenNames.add(key);
  linked.push({ name: link.name, path: link.path });
}

function findLinkByName(links, name) {
  const target = String(name ?? '').toLowerCase();
  if (!target) return null;
  return links.find((l) => String(l?.name ?? '').toLowerCase() === target) ?? null;
}

/**
 * Resolves linked folders that should be granted to a session via `--add-dir`.
 * Combines `@mentions`, plain-text link names (with `relie` and project-scope
 * guards), the assigned project's `link` items (plus a link named like the
 * project), and `ref:Project` references, then merges with existing `dirs`.
 */
export function resolveGrants({
  prompt = '',
  project = null,
  links = [],
  projectItems = [],
  dirs = [],
  refProjectItems = null,
} = {}) {
  const validLinks = Array.isArray(links)
    ? links.filter((l) => l && typeof l.name === 'string' && l.name && typeof l.path === 'string' && l.path)
    : [];

  const linked = [];
  const seenNames = new Set();

  // 1. Explicit @mentions
  for (const name of mentions(prompt)) {
    const match = findLinkByName(validLinks, name);
    if (match) addUniqueLink(linked, seenNames, match);
  }

  // 2. Plain-text link names in the user instruction (before synthetic context wrappers)
  const userInput = String(prompt ?? '').split('\n\n[')[0].toLowerCase();
  const words = new Set(userInput.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean));
  const projectLower = project ? String(project).toLowerCase() : null;
  const isRelieProject = projectLower === 'relie';

  for (const link of validLinks) {
    const nameLower = link.name.toLowerCase();
    if (nameLower === 'relie' && !isRelieProject) continue;
    if (projectLower && projectLower !== nameLower) continue;
    if (words.has(nameLower)) {
      addUniqueLink(linked, seenNames, link);
    }
  }

  // 3. Assigned project's linked folders + link named like the project
  if (project) {
    const names = [];
    if (Array.isArray(projectItems)) {
      for (const item of projectItems) {
        if (item?.kind === 'link' && item?.ref) {
          names.push(String(item.ref));
        }
      }
    }
    if (!names.some((n) => n.toLowerCase() === projectLower)) {
      names.push(String(project));
    }
    for (const name of names) {
      const match = findLinkByName(validLinks, name);
      if (match) addUniqueLink(linked, seenNames, match);
    }
  }

  // 4. `ref:ProjectName` references in prompt
  for (const word of String(prompt ?? '').split(/\s+/)) {
    if (!word.startsWith('ref:')) continue;
    const refName = word.slice(4).replace(/^[^\p{L}\p{N}_-]+|[^\p{L}\p{N}_-]+$/gu, '');
    if (!refName) continue;

    const names = [];
    if (typeof refProjectItems === 'function') {
      const items = refProjectItems(refName) ?? [];
      for (const item of items) {
        if (item?.kind === 'link' && item?.ref) {
          names.push(String(item.ref));
        }
      }
    }
    if (!names.some((n) => n.toLowerCase() === refName.toLowerCase())) {
      names.push(refName);
    }
    for (const name of names) {
      const match = findLinkByName(validLinks, name);
      if (match) addUniqueLink(linked, seenNames, match);
    }
  }

  // 5. Merge with existing session dirs (case-insensitive path dedup)
  const mergedDirs = [];
  const seenPaths = new Set();
  const pushDir = (p) => {
    if (typeof p !== 'string' || p.length === 0) return;
    const key = p.toLowerCase();
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    mergedDirs.push(p);
  };

  if (Array.isArray(dirs)) {
    for (const d of dirs) pushDir(d);
  }
  for (const l of linked) {
    pushDir(l.path);
  }

  return { dirs: mergedDirs, linked };
}
