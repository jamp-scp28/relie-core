/**
 * Pure diff verification against a batch plan's owned files and size budget.
 * Generated files (*.Designer.cs, *.g.cs, lockfiles, and custom globs) are
 * counted separately and excluded from budget and ownership failures.
 */

export const DEFAULT_GENERATED_GLOBS = [
  '*.Designer.cs',
  '*.g.cs',
  '*.g.i.cs',
  '*.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'packages.lock.json',
  'bun.lockb',
];

function normalizePath(p) {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveRenamePath(rawPath) {
  const braceRename = /^(.*)\{[^{}]*=>\s*([^{}]*)\}(.*)$/.exec(rawPath);
  if (braceRename) {
    return `${braceRename[1]}${braceRename[2]}${braceRename[3]}`.replace(/\/+/g, '/');
  }
  const plainRename = /^(.+?)\s*=>\s*(.+)$/.exec(rawPath);
  if (plainRename) return plainRename[2].trim();
  return rawPath;
}

function globToRegExp(glob) {
  const norm = normalizePath(glob);
  if (!norm) return null;
  let pattern = '';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          pattern += '(?:.*/)?';
          i += 2;
        } else {
          pattern += '.*';
          i += 1;
        }
      } else {
        pattern += '[^/]*';
      }
    } else if (ch === '?') {
      pattern += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      pattern += `\\${ch}`;
    } else {
      pattern += ch;
    }
  }
  const anchored = norm.includes('/') ? `^${pattern}$` : `(?:^|.*/)${pattern}$`;
  return new RegExp(anchored, 'i');
}

function toCount(val) {
  if (val === '-' || val == null || val === '') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Parses `git diff --numstat` text or an array of `{ file|path, added, deleted }` entries
 * into unique file records `{ file, added, deleted }`.
 * @param {string | Array<{ file?: string, path?: string, added?: number, deleted?: number, insertions?: number, deletions?: number }>} numstat
 * @returns {Array<{ file: string, added: number, deleted: number }>}
 */
export function parseNumstat(numstat) {
  const byFile = new Map();
  const addEntry = (rawFile, added, deleted) => {
    const file = normalizePath(resolveRenamePath(rawFile));
    if (!file) return;
    const prev = byFile.get(file);
    if (prev) {
      prev.added += added;
      prev.deleted += deleted;
    } else {
      byFile.set(file, { file, added, deleted });
    }
  };

  if (typeof numstat === 'string') {
    for (const line of numstat.split(/\r?\n/)) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line.trim());
      if (!m) continue;
      addEntry(m[3], toCount(m[1]), toCount(m[2]));
    }
  } else if (Array.isArray(numstat)) {
    for (const item of numstat) {
      if (!item) continue;
      const rawFile = item.file ?? item.path ?? '';
      const added = toCount(item.added ?? item.insertions);
      const deleted = toCount(item.deleted ?? item.deletions);
      addEntry(rawFile, added, deleted);
    }
  }

  return [...byFile.values()];
}

function compileMatchers(patterns) {
  const out = [];
  for (const raw of Array.isArray(patterns) ? patterns : []) {
    const norm = normalizePath(raw);
    if (!norm) continue;
    const re = globToRegExp(norm);
    if (re) out.push({ raw: norm, re });
  }
  return out;
}

function matchesAny(file, matchers) {
  return matchers.some((m) => m.re.test(file));
}

function buildOwnedMatchers(ownedFiles) {
  const out = [];
  for (const raw of ownedFiles) {
    const norm = normalizePath(raw);
    if (!norm) continue;
    if (/[*?]/.test(norm)) {
      const re = globToRegExp(norm);
      if (re) out.push({ exact: null, re });
    } else {
      out.push({ exact: norm, re: null });
    }
  }
  return out;
}

function isOwned(file, ownedMatchers) {
  return ownedMatchers.some((m) => (m.exact != null ? file === m.exact : m.re.test(file)));
}

/**
 * Checks a git diff (`--numstat`) against a plan's `ownedFiles`, `budget`, and `generatedGlobs`.
 * @param {object} opts
 * @param {string | Array<object>} opts.numstat
 * @param {string[] | null | undefined} [opts.ownedFiles]
 * @param {{ files?: number | null, lines?: number | null, generated?: string[] } | null} [opts.budget]
 * @param {string[]} [opts.generatedGlobs]
 * @returns {{
 *   ok: boolean,
 *   outsideFiles: string[],
 *   totals: { files: number, added: number, deleted: number, lines: number },
 *   generated: { files: number, added: number, deleted: number, lines: number, paths: string[] },
 *   overBudget: boolean,
 *   summary: string,
 * }}
 */
export function checkDiffAgainstPlan({ numstat, ownedFiles, budget, generatedGlobs } = {}) {
  const entries = parseNumstat(numstat);
  const genMatchers = compileMatchers([
    ...DEFAULT_GENERATED_GLOBS,
    ...(Array.isArray(budget?.generated) ? budget.generated : []),
    ...(Array.isArray(generatedGlobs) ? generatedGlobs : []),
  ]);

  const checkOwnership = Array.isArray(ownedFiles);
  const ownedMatchers = checkOwnership ? buildOwnedMatchers(ownedFiles) : [];

  const totals = { files: 0, added: 0, deleted: 0, lines: 0 };
  const generated = { files: 0, added: 0, deleted: 0, lines: 0, paths: [] };
  const outsideFiles = [];

  for (const entry of entries) {
    const lineCount = entry.added + entry.deleted;
    if (matchesAny(entry.file, genMatchers)) {
      generated.files += 1;
      generated.added += entry.added;
      generated.deleted += entry.deleted;
      generated.lines += lineCount;
      generated.paths.push(entry.file);
      continue;
    }

    totals.files += 1;
    totals.added += entry.added;
    totals.deleted += entry.deleted;
    totals.lines += lineCount;

    if (checkOwnership && !isOwned(entry.file, ownedMatchers)) {
      outsideFiles.push(entry.file);
    }
  }

  const maxFiles = budget?.files != null && Number.isFinite(Number(budget.files)) ? Number(budget.files) : null;
  const maxLines = budget?.lines != null && Number.isFinite(Number(budget.lines)) ? Number(budget.lines) : null;
  const overFiles = maxFiles != null && totals.files > maxFiles;
  const overLines = maxLines != null && totals.lines > maxLines;
  const overBudget = overFiles || overLines;
  const ok = outsideFiles.length === 0 && !overBudget;

  const issues = [];
  if (outsideFiles.length > 0) {
    issues.push(`outside owned files (${outsideFiles.length}): ${outsideFiles.join(', ')}`);
  }
  if (overBudget) {
    const parts = [];
    if (overFiles) parts.push(`${totals.files} files > ${maxFiles} files`);
    if (overLines) parts.push(`${totals.lines} lines > ${maxLines} lines`);
    issues.push(`over budget (${parts.join(', ')})`);
  }

  const genNote = generated.files > 0 ? `, ${generated.files} generated` : '';
  const summary = ok
    ? `OK: ${totals.files} files, ${totals.lines} lines${genNote}`
    : `${issues.join('; ')} (${totals.files} files, ${totals.lines} lines${genNote})`;

  return { ok, outsideFiles, totals, generated, overBudget, summary };
}
