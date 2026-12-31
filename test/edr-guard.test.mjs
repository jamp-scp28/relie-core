import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundledDependencies',
  'bundleDependencies',
];

// Host names are also data in the Island deny list and negative Rust tests.
// Keep the checks on executable code, including the native launch functions.
function isBlockedHostFixture(path, line, rustTest) {
  if (path === 'web/island/blocked-hosts.json') return /^\s*"(?:powershell|pwsh)",?\s*$/i.test(line);
  if (!rustTest) return false;
  if (line.trim() === '("Windows PowerShell ISE".to_string(), ise_lnk.clone()),') return true;
  return /^\s*(?:r?"[^"]*"(?:\.to_string\(\))?,?|let \w+ = make_lnk\("[^"]+", r"[^"]+"\);|(?:assert!\()?resolve_launch_target\("[^"]+", &installed\)\.is_err\(\)[,);]*)\s*$/.test(line);
}

const FORBIDDEN_PATTERNS = [
  {
    name: '.node addon reference',
    regex: /\.node\b/i,
    // Browser client code (DOM Range .node, d3 .node(), ReactFlow node objects, ...node spread)
    // cannot load native .node addons; only flag quoted .node addon filenames in web/public/.
    allowLine: (relPath, line) =>
      relPath.startsWith('web/public/') && !/['"`][^'"`\n]*\.node['"`]/i.test(line),
  },
  { name: 'shell: true', regex: /\bshell\s*:\s*true\b/ },
  // gates.mjs only classifies agent tool-call names (so brain checks like the force-push block also
  // cover PowerShell tool calls). The Island intent regex only classifies speech.
  { name: 'powershell', regex: /\bpowershell\b/i, allowLine: (path, line, rustTest) =>
    path === 'src/domain/brain/gates.mjs' || isBlockedHostFixture(path, line, rustTest)
    || (path === 'web/server/voice-brain.mjs' && /^const WIN_INTENT_RE = \/[^/]+\/i;$/.test(line)) },
  { name: 'pwsh', regex: /\bpwsh\b/i, allowLine: (path, line, rustTest) =>
    path === 'src/domain/brain/gates.mjs' || isBlockedHostFixture(path, line, rustTest) },
  {
    name: '.ps1 script',
    regex: /\.ps1\b/i,
    // Prose hint in brief.mjs output; not an executed script.
    allowLine: (relPath, line) =>
      relPath === 'src/app/brief.mjs' && line.includes('brief.ps1 --only declined'),
  },
  { name: 'cmd.exe', regex: /\bcmd\.exe\b/i, allowLine: isBlockedHostFixture },
  { name: "spawnSync('where'", regex: /\bspawnSync\s*\(\s*['"`]where\b/i },
  { name: 'windowsHide: true', regex: /\bwindowsHide\s*:\s*true\b/ },
];

/**
 * Recursively collect all files under a directory or return a single file path.
 * @param {string} targetPath
 * @returns {string[]}
 */
function collectFiles(targetPath) {
  const stat = statSync(targetPath, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isFile()) return [targetPath];
  const out = [];
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      // Cargo build output (gitignored, e.g. web/island/target) is not shipped source.
      if (entry.name === 'target' && statSync(join(targetPath, 'Cargo.toml'), { throwIfNoEntry: false })) continue;
      out.push(...collectFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

const TARGET_FILES = [
  join(ROOT, 'package.json'),
  ...collectFiles(join(ROOT, 'bin')),
  ...collectFiles(join(ROOT, 'src')),
  ...collectFiles(join(ROOT, 'web')),
  ...collectFiles(join(ROOT, 'plugins')),
];

describe('EDR guardrails', () => {
  it('requires Node >=22.13 and zero npm dependencies in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.engines?.node, '>=22.13');
    for (const field of DEP_FIELDS) {
      const deps = pkg[field];
      assert.equal(
        deps == null || Object.keys(deps).length === 0,
        true,
        `package.json must not declare ${field}`,
      );
    }
  });

  it('contains no .node native addon binaries in bin/, src/, web/, or plugins/', () => {
    const addonFiles = TARGET_FILES
      .map((f) => relative(ROOT, f).replace(/\\/g, '/'))
      .filter((rel) => rel.endsWith('.node'));
    assert.deepEqual(addonFiles, [], `Found native addon files: ${addonFiles.join(', ')}`);
  });

  for (const rule of FORBIDDEN_PATTERNS) {
    it(`forbids ${rule.name} across package.json, bin/, src/, web/, and plugins/`, () => {
      const hits = [];
      for (const file of TARGET_FILES) {
        const relPath = relative(ROOT, file).replace(/\\/g, '/');
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        const rustTests = relPath === 'web/island/src/windows_ops.rs' ? lines.findIndex((line, i) =>
          line === '#[cfg(test)]' && lines[i + 1] === 'mod tests {') : -1;
        lines.forEach((line, idx) => {
          if (rule.regex.test(line) && !rule.allowLine?.(relPath, line, rustTests >= 0 && idx > rustTests)) {
            hits.push(`${relPath}:${idx + 1}: ${line.trim()}`);
          }
        });
      }
      assert.deepEqual(hits, [], `Found forbidden ${rule.name}:\n${hits.join('\n')}`);
    });
  }
});
