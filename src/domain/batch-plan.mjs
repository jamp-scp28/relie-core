/**
 * Pure parsing of a /batch-plan reply: the "What You Are Approving (Expected Result)" bullets and the
 * "Wave | Task | Owned Files | Expected Outcome | Verification" table. The batch views use this to show
 * what a batch is for (and what each task should deliver) next to its tasks.
 */

import { parseBooleanFlag, pickExecutionPolicy } from './execution-policy.mjs';

const RESULT_LABEL = /^(?:what you are approving\s*\(\s*expected\s+result\s*\)|expected\s+result)\s*:?\s*$/i;

function resultHeading(line) {
  const tag = line.match(/^\s*<bullets\b[^>]*\btitle\s*=\s*["']([^'"]+)["'][^>]*>\s*$/i);
  if (tag) return RESULT_LABEL.test(tag[1].trim()) ? '' : null;
  const heading = line.match(/^\s*#{1,6}\s+(.+)$/);
  const bold = (heading?.[1] ?? line).match(/^\s*\*\*(.+?)\*\*\s*:?\s*(.*)$/);
  if (bold && RESULT_LABEL.test(bold[1])) return bold[2];
  // Sectioned replies only allow `## Title :: one-line summary` headings inside <details>.
  return heading && RESULT_LABEL.test(heading[1].replace(/\s+::\s.*$/, '').trim()) ? '' : null;
}

function cleanLine(line) {
  return String(line ?? '').replace(/\s+$/, '');
}

/** True when `line` starts another section: a heading, a rule, a table, or a bold label like `**Target:**`. */
function isSectionBreak(line) {
  const t = line.trim();
  if (/^#{1,6}\s/.test(t)) return true;
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) return true;
  if (t.startsWith('|')) return true;
  if (/^\*\*[^*]+:?\*\*:?\s*$/.test(t)) return true;
  // A lone tag line, such as the `</bullets>` that closes a sectioned-reply section.
  if (/^<\/?[a-z][\w-]*(?:\s[^>]*)?>$/i.test(t)) return true;
  return false;
}

/**
 * Returns the Expected Result section of a plan reply (bullets/paragraph lines, Markdown kept),
 * or `''` when there is none.
 * @param {string} text
 * @returns {string}
 */
export function extractExpectedResult(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let at = -1;
  let inline = '';
  let fence = '';
  for (const [i, line] of lines.entries()) {
    const marker = line.trim().match(/^(\x60{3}|~~~)/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = '';
      continue;
    }
    if (fence) continue;
    const label = resultHeading(line);
    if (label === null) continue;
    if (at !== -1) throw new Error('Ambiguous batch plan. Use exactly one Expected Result section.');
    at = i;
    inline = label;
  }
  if (at === -1) return '';
  const out = [];
  if (inline) out.push(inline);

  for (let i = at + 1; i < lines.length; i += 1) {
    const line = cleanLine(lines[i]);
    if (!line.trim()) {
      if (out.length > 0) {
        // A blank line ends the section unless more bullets follow right after it.
        const next = lines.slice(i + 1).find((l) => l.trim());
        if (!next || !/^\s*([-*•]|\d+[.)])\s/.test(next)) break;
      }
      continue;
    }
    if (isSectionBreak(line)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** Splits a Markdown table row into trimmed cells (`\|` and pipes inside `code` stay in their cell). */
export function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  // Pipes inside `code` spans are not column separators.
  const cells = [];
  let cur = '';
  let inCode = false;
  for (const ch of t) {
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && cur.endsWith('\\')) {
      cur = `${cur.slice(0, -1)}|`;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseFiles(cell) {
  const s = String(cell ?? '').trim();
  if (!s || /^[-–—]$|^n\/?a$|^none$/i.test(s)) return [];
  const ticked = [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
  if (ticked.length > 0) return ticked;
  return s.split(/[,;]|<br\s*\/?>/i).map((x) => x.trim()).filter(Boolean);
}

const COLUMN_KEYS = [
  ['wave', /^wave$|^w$/],
  ['layer', /^layers?$/],
  ['task', /task|step|work/],
  ['ownedFiles', /owned|files?/],
  ['expectedOutcome', /outcome|result|deliver/],
  ['verification', /verif|check|test/],
  ['role', /^role$/],
  ['difficulty', /^(?:difficulty|complexity)$/],
  ['effort', /^(?:effort|reasoning\s*effort)$/],
  ['engine', /^engine$/],
  ['model', /^model$/],
  ['allowFallback', /^(?:allow\s*)?fallback$/],
  ['enginePin', /^engine\s*pin$/],
  ['modelPin', /^model\s*pin$/],
];

/**
 * Parses the wave-by-wave plan table. Rows come back in order as
 * `{ wave, task, ownedFiles, expectedOutcome, verification }`; `[]` when the reply has no such table.
 * @param {string} text
 * @returns {Array<{ wave: number | null, task: string, ownedFiles: string[], expectedOutcome: string, verification: string, layer?: string | number | object }>}
 */
const WAVE_PLAN_RE = /<wave-plan>\s*([\s\S]*?)\s*<\/wave-plan>/gi;

function parseWavePlanJsonPayload(text) {
  const matches = [...String(text ?? '').matchAll(WAVE_PLAN_RE)];
  if (matches.length === 0) return null;
  const raw = matches[matches.length - 1][1]
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeJsonLayer(layer) {
  if (typeof layer === 'string' && layer.trim()) return layer.trim();
  if (typeof layer === 'number' && Number.isFinite(layer)) return layer;
  if (layer && typeof layer === 'object' && !Array.isArray(layer)) return layer;
  return null;
}

function extractWavePlanJson(text) {
  const parsed = parseWavePlanJsonPayload(text);
  if (!parsed) return null;
  const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.tasks) ? parsed.tasks : null);
  if (!items || items.length === 0) return null;
  return items
    .map((item) => {
      const waveNum = Number(item?.wave);
      const task = String(item?.task ?? item?.title ?? '').trim();
      if (!task) return null;
      const layer = normalizeJsonLayer(item?.layer);
      const policy = pickExecutionPolicy(item);
      return {
        wave: Number.isFinite(waveNum) && waveNum > 0 ? waveNum : null,
        task,
        ownedFiles: Array.isArray(item?.ownedFiles)
          ? item.ownedFiles.map((f) => String(f ?? '').trim()).filter(Boolean)
          : [],
        expectedOutcome: String(item?.expectedOutcome ?? '').trim(),
        verification: String(item?.verification ?? '').trim(),
        ...(layer != null ? { layer } : {}),
        ...(typeof item?.engine === 'string' && item.engine ? { engine: item.engine } : {}),
        ...(typeof item?.model === 'string' && item.model ? { model: item.model } : {}),
        ...(typeof item?.repo === 'string' && item.repo.trim() ? { repo: item.repo.trim() } : {}),
        ...policy,
      };
    })
    .filter(Boolean);
}

export function extractWavePlan(text) {
  const fromJson = extractWavePlanJson(text);
  if (fromJson && fromJson.length > 0) return fromJson;
  const rows = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].trim().startsWith('|')) continue;
    const header = splitRow(lines[i]).map((h) => h.replace(/\*/g, '').trim().toLowerCase());
    if (!header.some((h) => /^wave$/.test(h)) || !header.some((h) => /task/.test(h))) continue;
    if (!/^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) continue;

    const index = {};
    header.forEach((h, col) => {
      const hit = COLUMN_KEYS.find(([key, re]) => index[key] == null && re.test(h));
      if (hit) index[hit[0]] = col;
    });

    for (let j = i + 2; j < lines.length && lines[j].trim().startsWith('|'); j += 1) {
      const cells = splitRow(lines[j]);
      const cell = (key) => (index[key] != null ? cells[index[key]] ?? '' : '');
      const waveMatch = /(\d+)/.exec(cell('wave'));
      const task = cell('task').replace(/\*\*/g, '').trim();
      if (!task) continue;
      const layer = cell('layer').replace(/\*\*/g, '').trim();
      const engine = cell('engine').replace(/[`*]/g, '').trim();
      const model = cell('model').replace(/[`*]/g, '').trim();
      const rawRole = cell('role').replace(/[`*]/g, '').trim();
      const rawDiff = cell('difficulty').replace(/[`*]/g, '').trim();
      const rawEffort = cell('effort').replace(/[`*]/g, '').trim();
      const rawFallback = cell('allowFallback').replace(/[`*]/g, '').trim();
      const rawEnginePin = cell('enginePin').replace(/[`*]/g, '').trim();
      const rawModelPin = cell('modelPin').replace(/[`*]/g, '').trim();
      const parsedFallback = parseBooleanFlag(rawFallback);
      const parsedEnginePin = parseBooleanFlag(rawEnginePin);
      const parsedModelPin = parseBooleanFlag(rawModelPin);
      const policy = pickExecutionPolicy({
        ...(rawRole ? { role: rawRole } : {}),
        ...(rawDiff ? { difficulty: rawDiff } : {}),
        ...(rawEffort ? { effort: rawEffort } : {}),
        ...(parsedFallback !== undefined ? { allowFallback: parsedFallback === null ? rawFallback : parsedFallback } : {}),
        ...(parsedEnginePin !== undefined ? { enginePin: parsedEnginePin === null ? rawEnginePin : parsedEnginePin } : {}),
        ...(parsedModelPin !== undefined ? { modelPin: parsedModelPin === null ? rawModelPin : parsedModelPin } : {}),
      });
      rows.push({
        wave: waveMatch ? Math.max(1, Number(waveMatch[1])) : null,
        task,
        ownedFiles: parseFiles(cell('ownedFiles')),
        expectedOutcome: cell('expectedOutcome'),
        verification: cell('verification'),
        ...(layer ? { layer } : {}),
        ...(engine ? { engine } : {}),
        ...(model ? { model } : {}),
        ...policy,
      });
    }
  }
  return rows;
}

const TARGET_REPO_RE = /^\s*(?:[-*]\s*)?\**\s*target\s+repo(?:sitory)?\s*:?\s*\**\s*:?\s*(.+)$/im;
const LANDING_RE = /^\s*(?:[-*]\s*)?\**\s*landing\s*:?\s*\**\s*:?\s*(.+)$/im;
const LAYERS_RE = /^\s*(?:[-*]\s*)?\**\s*layers?\s*:?\s*\**\s*:?\s*(.*)$/im;
const SIZE_BUDGET_RE = /^\s*(?:[-*]\s*)?\**\s*size\s+budget\s*:?\s*\**\s*:?\s*(.+)$/im;
const GENERATED_RE = /^\s*(?:[-*]\s*)?\**\s*generated(?:\s+(?:files?|globs?))?\s*:?\s*\**\s*:?\s*(.+)$/im;

function parseWaveSpec(spec) {
  const waves = [];
  const seen = new Set();
  const pushWave = (n) => {
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      waves.push(n);
    }
  };
  for (const part of String(spec ?? '').split(/[,;]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = /(?:waves?|w)?\s*(\d+)\s*(?:[-–—]|\.\.)\s*(?:waves?|w)?\s*(\d+)/i.exec(trimmed);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > 0 && end >= start && end - start <= 1000) {
        for (let w = start; w <= end; w += 1) pushWave(w);
      } else {
        // Preserve reversed/invalid range endpoints so validateLayers can report them.
        pushWave(start);
        pushWave(end);
      }
      continue;
    }
    const single = /(?:waves?|w)?\s*(\d+)/i.exec(trimmed);
    if (single) pushWave(Number(single[1]));
  }
  return waves;
}

function parseLayersHeaderText(raw) {
  const layers = [];
  const numberedRe = /(\d+)\.\s*([^()·•;\n]+?)\s*\(([^)]+)\)/g;
  for (const m of raw.matchAll(numberedRe)) {
    const name = m[2].replace(/\*\*/g, '').replace(/`/g, '').trim();
    const waves = parseWaveSpec(m[3]);
    layers.push({ index: Number(m[1]), name, waves });
  }
  if (layers.length > 0) return layers;

  // Fallback for unnumbered items like `Core (W1) · UI (W2-W3)`
  const unnumberedRe = /([^()·•;\n]+?)\s*\(([^)]+)\)/g;
  let idx = 1;
  for (const m of raw.matchAll(unnumberedRe)) {
    const name = m[1].replace(/^[-*]\s*/, '').replace(/\*\*/g, '').replace(/`/g, '').trim();
    const waves = parseWaveSpec(m[2]);
    if (name && waves.length > 0) {
      layers.push({ index: idx, name, waves });
      idx += 1;
    }
  }
  return layers;
}

function parseRowLayer(rawLayer) {
  if (rawLayer && typeof rawLayer === 'object') {
    const idx = Number(rawLayer.index);
    const name = String(rawLayer.name ?? '').trim();
    return {
      index: Number.isInteger(idx) && idx > 0 ? idx : null,
      name: name || (Number.isInteger(idx) && idx > 0 ? `Layer ${idx}` : ''),
    };
  }
  if (typeof rawLayer === 'number' && Number.isFinite(rawLayer)) {
    const idx = Math.trunc(rawLayer);
    return idx > 0 ? { index: idx, name: `Layer ${idx}` } : null;
  }
  const s = String(rawLayer ?? '').replace(/\*\*/g, '').trim();
  if (!s) return null;
  const numPrefix = /^(\d+)\s*[.:)\-]\s*(.+)$/.exec(s);
  if (numPrefix) return { index: Number(numPrefix[1]), name: numPrefix[2].trim() };
  const layerWord = /^layer\s+(\d+)\s*(?:[:.\-]\s*(.+))?$/i.exec(s);
  if (layerWord) {
    const idx = Number(layerWord[1]);
    return { index: idx, name: (layerWord[2] ?? `Layer ${idx}`).trim() };
  }
  const justNum = /^(\d+)$/.exec(s);
  if (justNum) {
    const idx = Number(justNum[1]);
    return { index: idx, name: `Layer ${idx}` };
  }
  return { index: null, name: s };
}

/**
 * Extracts plan layers from `**Layers:** 1. <name> (W1) · 2. <name> (W2-W3)`,
 * or falls back to a `Layer` table column / `layer` field in wave-plan JSON rows.
 * @param {string} text
 * @param {Array<{ wave?: number | null, layer?: string | number | object }>} [rows]
 * @returns {Array<{ index: number, name: string, waves: number[] }>}
 */
export function extractLayers(text, rows) {
  const src = String(text ?? '');
  const m = LAYERS_RE.exec(src);
  if (m) {
    let body = m[1].trim();
    if (!body) {
      const lines = src.split(/\r?\n/);
      const startIdx = src.slice(0, m.index).split(/\r?\n/).length;
      const collected = [];
      for (let i = startIdx; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) {
          if (collected.length > 0) break;
          continue;
        }
        if (isSectionBreak(line)) break;
        collected.push(line);
      }
      body = collected.join(' · ');
    }
    const parsed = parseLayersHeaderText(body);
    if (parsed.length > 0) return parsed;
  }

  const list = Array.isArray(rows) ? rows : extractWavePlan(src);
  const byKey = new Map();
  let nextAutoIndex = 1;
  for (const row of list) {
    const info = parseRowLayer(row?.layer);
    if (!info || !info.name) continue;
    const key = info.index != null ? `idx:${info.index}` : `name:${info.name.toLowerCase()}`;
    let entry = byKey.get(key);
    if (!entry) {
      const index = info.index != null ? info.index : nextAutoIndex;
      if (info.index == null) nextAutoIndex += 1;
      else nextAutoIndex = Math.max(nextAutoIndex, info.index + 1);
      entry = { index, name: info.name, waves: [] };
      byKey.set(key, entry);
    }
    const w = Number(row?.wave);
    if (Number.isInteger(w) && w > 0 && !entry.waves.includes(w)) {
      entry.waves.push(w);
    }
  }
  return [...byKey.values()]
    .map((layer) => ({ ...layer, waves: [...layer.waves].sort((a, b) => a - b) }))
    .sort((a, b) => a.index - b.index);
}

/**
 * Validates that every wave in `rows` is in exactly one layer and layers are in
 * ascending, contiguous wave order.
 * @param {Array<{ index?: number, name?: string, waves?: number[] }>} layers
 * @param {Array<{ wave?: number | null } | number>} [rows]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateLayers(layers, rows = []) {
  const list = Array.isArray(layers) ? layers : [];
  if (list.length === 0) return { ok: true, errors: [] };

  const errors = [];
  const seenWaves = new Map();
  let prevWave = null;

  list.forEach((layer, idx) => {
    const label = `Layer ${layer?.index ?? idx + 1}${layer?.name ? ` (${layer.name})` : ''}`;
    const waves = Array.isArray(layer?.waves) ? layer.waves : [];
    if (waves.length === 0) {
      errors.push(`${label} has no waves`);
      return;
    }
    for (const rawW of waves) {
      const w = Number(rawW);
      if (!Number.isInteger(w) || w <= 0) {
        errors.push(`${label} has invalid wave ${String(rawW)}`);
        continue;
      }
      if (seenWaves.has(w)) {
        errors.push(`Wave ${w} is assigned to multiple layers (${seenWaves.get(w)} and ${label})`);
        continue;
      }
      seenWaves.set(w, label);
      if (prevWave != null) {
        if (w <= prevWave) {
          errors.push(`Layers must be in ascending wave order (${label} has wave ${w} after wave ${prevWave})`);
        } else if (w !== prevWave + 1) {
          errors.push(`Layers must be in contiguous wave order (gap between wave ${prevWave} and wave ${w})`);
        }
      }
      prevWave = w;
    }
  });

  const planWaves = new Set();
  for (const item of Array.isArray(rows) ? rows : []) {
    const w = typeof item === 'number' ? item : Number(item?.wave);
    if (Number.isInteger(w) && w > 0) planWaves.add(w);
  }
  for (const w of [...planWaves].sort((a, b) => a - b)) {
    if (!seenWaves.has(w)) {
      errors.push(`Wave ${w} is not assigned to any layer`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Extracts `**Size Budget:** N files, N lines` (or `<wave-plan>` JSON `budget`) plus `generated` globs.
 * Returns `null` when neither budget limits nor generated globs are present.
 * @param {string} text
 * @returns {{ files: number | null, lines: number | null, generated: string[] } | null}
 */
export function extractSizeBudget(text) {
  const src = String(text ?? '');
  let files = null;
  let lines = null;
  const generated = [];
  const addGlobs = (items) => {
    for (const item of items) {
      const g = String(item ?? '').replace(/^`|`$/g, '').trim();
      if (g && !generated.includes(g)) generated.push(g);
    }
  };

  const json = parseWavePlanJsonPayload(src);
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    const b = json.budget && typeof json.budget === 'object' ? json.budget : null;
    if (b) {
      const f = Number(b.files ?? b.maxFiles);
      const l = Number(b.lines ?? b.maxLines);
      if (Number.isFinite(f) && f >= 0) files = f;
      if (Number.isFinite(l) && l >= 0) lines = l;
      const g = b.generated ?? b.generatedGlobs;
      if (Array.isArray(g)) addGlobs(g);
    }
    const topGen = json.generated ?? json.generatedGlobs;
    if (Array.isArray(topGen)) addGlobs(topGen);
  }

  const budgetMatch = SIZE_BUDGET_RE.exec(src);
  if (budgetMatch) {
    const rest = budgetMatch[1].replace(/\*\*/g, '');
    const fMatch = /(\d+)\s*files?\b/i.exec(rest);
    const lMatch = /(\d+)\s*lines?\b/i.exec(rest);
    if (files == null && fMatch) files = Number(fMatch[1]);
    if (lines == null && lMatch) lines = Number(lMatch[1]);
    const inlineGen = /\bgenerated\s*:\s*([^)\n]+)/i.exec(rest);
    if (inlineGen) addGlobs(parseFiles(inlineGen[1]));
  }

  const genMatch = GENERATED_RE.exec(src);
  if (genMatch) {
    addGlobs(parseFiles(genMatch[1].replace(/\*\*/g, '')));
  }

  if (files == null && lines == null && generated.length === 0) return null;
  return { files, lines, generated };
}

/**
 * The repo a plan says it targets: its `**Target Repository:** \`name\`` line, else the repo most
 * `<wave-plan>` rows name. Returns `''` when the plan doesn't say.
 * @param {string} text
 * @param {Array<{ repo?: string }>} [rows]
 */
export function extractTargetRepo(text, rows = []) {
  const m = TARGET_REPO_RE.exec(String(text ?? ''));
  if (m) {
    const rest = m[1].replace(/\*\*/g, '').trim();
    const name = (/`([^`]+)`/.exec(rest)?.[1] ?? rest.split(/[\s,(]/)[0]).trim();
    if (name) return name;
  }
  const counts = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const repo = String(r?.repo ?? '').trim();
    if (repo) counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

/**
 * The landing mode a plan requests via its `**Landing:** stacked|pr|merge` line, normalized to
 * `'stack'`, `'pr'`, or `'merge'`. Returns `'stack'` when the plan has 2 or more layers, or `''`
 * when the plan doesn't specify a known landing mode.
 * @param {string} text
 * @param {Array<{ index: number, name: string, waves: number[] }>} [layers]
 * @returns {'stack' | 'pr' | 'merge' | ''}
 */
export function extractLanding(text, layers) {
  const resolvedLayers = Array.isArray(layers) ? layers : extractLayers(text);
  if (resolvedLayers.length >= 2) return 'stack';
  const m = LANDING_RE.exec(String(text ?? ''));
  if (!m) return '';
  const rest = m[1].replace(/\*\*/g, '').trim();
  const token = (/`([^`]+)`/.exec(rest)?.[1] ?? rest.split(/[\s,(—–]+/)[0]).trim().toLowerCase();
  if (token === 'stacked' || token === 'stack') return 'stack';
  if (token === 'pr' || token === 'merge') return token;
  return '';
}

/**
 * Finds the newest assistant turn that holds a batch plan and returns
 * `{ expectedResult, rows, targetRepo, landing, layers, layerErrors, budget }`,
 * or `null` when no turn looks like a plan.
 * @param {Array<{ role?: string, text?: string }>} turns chronological
 */
export function planFromTurns(turns, { snapshot = false } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const t = list[i];
    if (t?.role === 'user' && /\/batch-plan\b/i.test(t.text)) break;
    if (!t || t.role === 'user' || typeof t.text !== 'string') continue;
    const expectedResult = extractExpectedResult(t.text);
    const rows = extractWavePlan(t.text);
    if (expectedResult || rows.length > 0) {
      const layers = extractLayers(t.text, rows);
      const { errors: layerErrors } = validateLayers(layers, rows);
      return {
        ...(snapshot ? { planTurnId: t.id, planText: t.text, ...sourceRequest(list.slice(0, i)) } : {}),
        expectedResult,
        rows,
        targetRepo: extractTargetRepo(t.text, rows),
        landing: extractLanding(t.text, layers),
        layers,
        layerErrors,
        budget: extractSizeBudget(t.text),
      };
    }
  }
  return null;
}

// A short answer ("no, first, second") needs the questions it answered.
export function planningHistory(turns) {
  const history = [];
  let questions;
  for (const t of turns) {
    if (t.role === 'assistant') {
      questions = t.text?.match(/<questions>([\s\S]*?)<\/questions>/i)?.[1]?.trim();
    } else if (t.role === 'user' && t.text?.trim()) {
      history.push({ id: '[U' + (t.id ?? history.length + 1) + ']', ...(questions ? { questions } : {}), text: t.text });
      questions = undefined;
    }
  }
  return history;
}

function sourceRequest(turns) {
  const history = planningHistory(turns);
  const start = history.findLastIndex(t => /\/batch-plan\b/i.test(t.text));
  return {
    request: history.map(t => (t.questions ? 'Prior questions (reference only) ' + t.questions + '\n' : '') + t.id + ' ' + t.text).join('\n'),
    sources: start > 0 ? history.slice(0, start).map(t => t.id) : [],
  };
}

function words(s) {
  return new Set(
    String(s ?? '')
      .toLowerCase()
      .split(/[^a-z0-9_.\-/]+/)
      .filter((w) => w.length >= 4),
  );
}

function matchScore(task, row) {
  const hay = `${task?.title ?? ''}\n${task?.prompt ?? ''}`.toLowerCase();
  const refs = hay.match(/\[r\d+\]/g) ?? [];
  const outcome = row.expectedOutcome?.toLowerCase() ?? '';
  if (refs.length && !refs.some(ref => outcome.includes(ref))) return 0;
  let score = refs.length ? 10 : 0;
  if (task.title?.toLowerCase() === row.task.toLowerCase() || hay.split('\n').includes(row.task.toLowerCase())) score += 20;
  for (const f of row.ownedFiles) {
    const file = f.toLowerCase();
    const base = file.split('/').pop();
    if (hay.includes(file)) score += 4;
    else if (base && base.length >= 4 && hay.includes(base)) score += 2;
  }
  const taskWords = words(hay);
  for (const w of words(row.task)) if (taskWords.has(w)) score += 1;
  return score;
}

/**
 * Pairs batch tasks with plan rows and fills in each task's missing `ownedFiles`, `expectedOutcome`
 * and `verification`. Rows only pair with tasks in the same wave (when both know their wave), best
 * match first, each row used once; tasks with nothing in common with any row are left as they are.
 * @template T
 * @param {T[]} tasks
 * @param {ReturnType<typeof extractWavePlan>} rows
 * @returns {T[]}
 */
export function applyPlanToTasks(tasks, rows) {
  const list = Array.isArray(tasks) ? tasks : [];
  const plan = Array.isArray(rows) ? rows : [];
  if (list.length === 0 || plan.length === 0) return list;

  const pairs = [];
  list.forEach((task, ti) => {
    const wave = Number(task?.wave) || null;
    plan.forEach((row, ri) => {
      if (wave != null && row.wave != null && row.wave !== wave) return;
      const score = matchScore(task, row);
      if (score > 0) pairs.push({ ti, ri, score });
    });
  });
  pairs.sort((a, b) => b.score - a.score || a.ti - b.ti || a.ri - b.ri);

  const byTask = new Map();
  const usedRows = new Set();
  for (const p of pairs) {
    if (byTask.has(p.ti) || usedRows.has(p.ri)) continue;
    byTask.set(p.ti, plan[p.ri]);
    usedRows.add(p.ri);
  }

  return list.map((task, ti) => {
    const row = byTask.get(ti);
    if (!row) return task;
    const owned = Array.isArray(task?.ownedFiles) && task.ownedFiles.length > 0 ? task.ownedFiles : row.ownedFiles;
    const taskPolicy = pickExecutionPolicy(task);
    const rowPolicy = pickExecutionPolicy(row);
    const mergedPolicy = { ...rowPolicy, ...taskPolicy };
    const rowEngine = typeof row.engine === 'string' ? row.engine.trim() : '';
    const rowModel = typeof row.model === 'string' ? row.model.trim() : '';
    const useRowEngine = (!taskPolicy.enginePin && rowPolicy.enginePin && rowEngine) || !String(task?.engine ?? '').trim();
    const useRowModel = (!taskPolicy.modelPin && rowPolicy.modelPin && rowModel) || !String(task?.model ?? '').trim();
    const engine = useRowEngine ? (rowEngine || String(task?.engine ?? '').trim()) : String(task?.engine ?? '').trim();
    const model = useRowModel ? (rowModel || String(task?.model ?? '').trim()) : String(task?.model ?? '').trim();
    return {
      ...task,
      ownedFiles: owned,
      expectedOutcome: String(task?.expectedOutcome ?? '').trim() || row.expectedOutcome,
      verification: String(task?.verification ?? '').trim() || row.verification,
      ...(engine ? { engine } : {}),
      ...(model ? { model } : {}),
      ...mergedPolicy,
    };
  });
}
