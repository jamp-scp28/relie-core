/**
 * CLI handlers for `relie brain ...` and `relie hook --engine <claude|agy|codex>`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildCodexHookArgs } from '../../infra/codex-hooks.mjs';
import { resolveCodexBin } from '../../infra/codex-config.mjs';
import {
  captureCorrectionIfNeeded,
  redistill,
  rescanSessionCorrections,
  runAutoDistill,
  runBrainHook,
} from '../../app/brain.mjs';
import {
  chooseRoute,
  explainDecision,
  getAdaptivePolicy,
  getAdaptiveStats,
  setAdaptivePolicy,
} from '../../app/adaptive-brain.mjs';
import { normalizeEngineId } from '../../domain/engines.mjs';
import { readBudgetSettings, readDelegationSettings } from '../../infra/settings.mjs';
import { getSession, getTurns } from '../../infra/db/sessions.mjs';
import { buildDistillPrompt, normalizeHookEngine } from '../../domain/brain/hooks.mjs';
import {
  addBrainCase,
  addBrainItem,
  approveBrainItem,
  collapseLegacyKnowledge,
  ensureBrainSchema,
  exportBrain,
  getBrainEffectivenessMetrics,
  getTurnMetricsSummary,
  importBrain,
  listBrainCases,
  listBrainItems,
  retireBrainItem,
  updateBrainCaseStatus,
} from '../../infra/db/brain.mjs';
import { CliError } from './args.mjs';

function parseOptionalInt(raw, label) {
  if (raw == null || raw === '') return null;
  const cleaned = String(raw).trim().replace(/^#/, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new CliError(`Invalid ${label}: ${raw}`);
  }
  return Number.parseInt(cleaned, 10);
}

function parseOptionalNumber(raw, label) {
  if (raw == null || raw === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) {
    throw new CliError(`Invalid ${label}: ${raw}`);
  }
  return n;
}

function parseOptionalJsonObject(raw, label) {
  if (raw == null || raw === '') return null;
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('must be a JSON object');
    }
    return parsed;
  } catch (err) {
    throw new CliError(`Invalid ${label} JSON: ${err.message}`);
  }
}

function buildPolicyPatchFromValues(values) {
  const patch = {};
  if (values.enable && values.disable) {
    throw new CliError('Cannot pass both --enable and --disable');
  }
  if (values.enable) patch.enabled = true;
  if (values.disable) patch.enabled = false;

  if (values['strict-budget'] && values['no-strict-budget']) {
    throw new CliError('Cannot pass both --strict-budget and --no-strict-budget');
  }
  if (values['strict-budget']) patch.strictBudget = true;
  if (values['no-strict-budget']) patch.strictBudget = false;

  const budget = {};
  if (values['max-cost'] !== undefined) {
    budget.maxCostUsd = parseOptionalNumber(values['max-cost'], 'max-cost');
  }
  if (values['max-tokens'] !== undefined) {
    budget.maxTokens = parseOptionalInt(values['max-tokens'], 'max-tokens');
  }
  if (values['max-duration-ms'] !== undefined) {
    budget.maxDurationMs = parseOptionalInt(values['max-duration-ms'], 'max-duration-ms');
  }
  if (values['max-retries'] !== undefined) {
    budget.maxRetries = parseOptionalInt(values['max-retries'], 'max-retries');
  }
  if (Object.keys(budget).length > 0) {
    patch.budget = budget;
  }

  if (values.weights !== undefined) {
    patch.weights = parseOptionalJsonObject(values.weights, '--weights');
  }
  if (values.prior !== undefined) {
    patch.prior = parseOptionalJsonObject(values.prior, '--prior');
  }
  if (values['half-life-ms'] !== undefined) {
    patch.halfLifeMs = parseOptionalNumber(values['half-life-ms'], 'half-life-ms');
  }
  if (values['policy-version'] !== undefined) {
    patch.policyVersion = String(values['policy-version']).trim();
  }
  return patch;
}

function parseTriggersArg(values) {
  let triggers = {};
  if (values.triggers) {
    try {
      const parsed = JSON.parse(values.triggers);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        triggers = parsed;
      }
    } catch (err) {
      throw new CliError(`Invalid --triggers JSON: ${err.message}`);
    }
  }
  if (values.keywords) {
    triggers.keywords = String(values.keywords)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (values.always) {
    triggers.always = true;
  }
  return triggers;
}

function formatBrainItems(items) {
  if (!items.length) return 'No brain items found.\n';
  return (
    items
      .map((i) => {
        const scope = [
          i.goalId != null ? `goal:#${i.goalId}` : null,
          i.loopId != null ? `loop:#${i.loopId}` : null,
          i.stepKey ? `step:${i.stepKey}` : null,
          i.repo ? `repo:${i.repo}` : null,
          i.project ? `project:${i.project}` : null,
        ]
          .filter(Boolean)
          .join(' ') || 'global';
        const body = i.body ? ` — ${i.body.slice(0, 120)}` : '';
        return `[B#${i.id}] (${i.kind}/${i.status}) [${scope}] ${i.title}${body} (uses:${i.useCount}, ~${i.tokenEst}t)`;
      })
      .join('\n') + '\n'
  );
}

function formatBrainCases(cases) {
  if (!cases.length) return 'Brain inbox is empty.\n';
  return (
    cases
      .map(
        (c) =>
          `[Case #${c.id}] (${c.status}, score=${c.signalScore}, ${c.category || 'steering'}) ${c.correctionText.slice(0, 140)}`,
      )
      .join('\n') + '\n'
  );
}

async function readStdinText(ctx) {
  if (typeof ctx.stdinText === 'string') return ctx.stdinText;
  const stream = ctx.stdin ?? process.stdin;
  if (!stream || stream.isTTY) return '';
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handleBrain(db, positionals, values, json, ctx = {}) {
  ensureBrainSchema(db);
  const sub = positionals[1];

  switch (sub) {
    case 'list': {
      const items = listBrainItems(db, {
        status: values.status || undefined,
        kind: values.kind || undefined,
        project: values.project || undefined,
        repo: values.repo || undefined,
        goalId: parseOptionalInt(values.goal, 'goal id'),
        loopId: parseOptionalInt(values.loop, 'loop id'),
        stepKey: values.step || undefined,
        limit: values.limit ? parseOptionalInt(values.limit, 'limit') : 200,
      });
      return json ? JSON.stringify(items, null, 2) + '\n' : formatBrainItems(items);
    }

    case 'add': {
      const title = positionals.slice(2).join(' ').trim();
      if (!title) {
        throw new CliError(
          'Usage: relie brain add <title> [--body <text>] [--kind rule|gotcha|postmortem|note|check|decision|reference] [--status inbox|approved] [--applies <text>] [--does-not-apply <text>] [--keywords <csv>] [--triggers <json>]',
        );
      }
      const item = addBrainItem(db, {
        title,
        body: values.body ?? values.content ?? '',
        kind: values.kind ?? 'rule',
        status: values.status ?? 'approved',
        applies: values.applies ?? '',
        doesNotApply: values['does-not-apply'] ?? '',
        triggers: parseTriggersArg(values),
        project: values.project ?? null,
        repo: values.repo ?? null,
        goalId: parseOptionalInt(values.goal, 'goal id'),
        loopId: parseOptionalInt(values.loop, 'loop id'),
        stepKey: values.step ?? null,
        sourceKind: 'manual',
      });
      return json
        ? JSON.stringify(item, null, 2) + '\n'
        : `Added [B#${item.id}] (${item.kind}/${item.status}): ${item.title}\n`;
    }

    case 'approve': {
      const id = parseOptionalInt(positionals[2], 'brain item id');
      if (id == null) throw new CliError('Usage: relie brain approve <id> [--revive]');
      let updated;
      try {
        updated = approveBrainItem(db, id, { revive: Boolean(values.revive) });
      } catch (err) {
        throw new CliError(err.message);
      }
      if (!updated) throw new CliError(`Brain item #${id} not found`);
      return json
        ? JSON.stringify(updated, null, 2) + '\n'
        : `Approved [B#${updated.id}]: ${updated.title}\n`;
    }

    case 'retire': {
      const id = parseOptionalInt(positionals[2], 'brain item id');
      if (id == null) throw new CliError('Usage: relie brain retire <id> [--reason <text>]');
      const updated = retireBrainItem(db, id, values.reason ?? null);
      if (!updated) throw new CliError(`Brain item #${id} not found`);
      return json
        ? JSON.stringify(updated, null, 2) + '\n'
        : `Retired [B#${updated.id}]: ${updated.title}\n`;
    }

    case 'inbox': {
      const cases = listBrainCases(db, {
        status: values.status || 'inbox',
        limit: values.limit ? parseOptionalInt(values.limit, 'limit') : 100,
      });
      return json ? JSON.stringify(cases, null, 2) + '\n' : formatBrainCases(cases);
    }

    case 'log': {
      const text = positionals.slice(2).join(' ').trim();
      if (!text) throw new CliError('Usage: relie brain log "<correction text>" [--goal <id>] [--project <name>]');
      const res = captureCorrectionIfNeeded(db, {
        prompt: text,
        goalId: parseOptionalInt(values.goal, 'goal id'),
        project: values.project ?? null,
      });
      const brainCase =
        res.brainCase ??
        addBrainCase(db, {
          correctionText: text,
          goalId: parseOptionalInt(values.goal, 'goal id'),
          project: values.project ?? null,
          signalSource: 'manual',
          signalScore: 1,
          category: 'manual',
        });
      return json
        ? JSON.stringify(brainCase, null, 2) + '\n'
        : `Logged correction case #${brainCase.id} to brain inbox.\n`;
    }

    case 'dismiss': {
      const id = parseOptionalInt(positionals[2], 'case id');
      if (id == null) throw new CliError('Usage: relie brain dismiss <caseId>');
      const updated = updateBrainCaseStatus(db, id, 'dismissed');
      if (!updated) throw new CliError(`Brain case #${id} not found`);
      return json
        ? JSON.stringify(updated, null, 2) + '\n'
        : `Dismissed brain case #${updated.id}.\n`;
    }

    case 'rescan': {
      const goalId = parseOptionalInt(values.goal, 'goal id');
      const sessionIds = positionals[2]
        ? [positionals[2]]
        : goalId != null
          ? db.prepare('SELECT id FROM sessions WHERE goal_id = ?1 ORDER BY created_at').all(goalId).map((r) => r.id)
          : null;
      if (!sessionIds) throw new CliError('Usage: relie brain rescan <sessionId> | --goal <id>');
      const res = { scanned: 0, logged: [] };
      for (const sessionId of sessionIds) {
        const session = getSession(db, sessionId);
        if (!session) throw new CliError(`Session ${sessionId} not found`);
        const r = rescanSessionCorrections(db, {
          sessionId,
          turns: getTurns(db, sessionId),
          goalId: session.goalId ?? null,
          project: session.project ?? null,
        });
        res.scanned += r.scanned;
        res.logged.push(...r.logged);
      }
      if (json) return JSON.stringify(res, null, 2) + '\n';
      const lines = [
        `Scanned ${res.scanned} turns in ${sessionIds.length} session(s); logged ${res.logged.length} new correction case(s).`,
      ];
      for (const c of res.logged) lines.push(`  #${c.id} [${c.category}] ${String(c.correctionText).replace(/\s+/g, ' ').slice(0, 90)}`);
      return lines.join('\n') + '\n';
    }

    case 'redistill':
    case 'distill': {
      const isRedistill = sub === 'redistill';
      if (values.run || isRedistill) {
        const goalId = parseOptionalInt(values.goal, 'goal id');
        const sessionId = values.session || null;
        if (isRedistill && goalId == null && !sessionId && !values.all) {
          throw new CliError('Usage: relie brain redistill --goal <id> | --session <id> | --all [--engine <e>] [--approve]');
        }
        const opts = {
          engine: values.engine || 'claude',
          autoApprove: Boolean(values.approve),
          cwd: ctx.workspace || process.cwd(),
        };
        const res = isRedistill
          ? await redistill(db, { ...opts, goalId, sessionId, all: Boolean(values.all) })
          : await runAutoDistill(db, {
              ...opts,
              goalId,
              sessionId,
              limit: values.limit ? parseOptionalInt(values.limit, 'limit') : 40,
            });
        if (json) return JSON.stringify(res, null, 2) + '\n';
        const fmt = (i) => {
          const scope = i.goalId != null ? `goal:#${i.goalId}` : i.project ? `project:${i.project}` : 'global';
          const always = i.triggers?.always ? ' always' : '';
          return `  [B#${i.id}] (${i.kind}/${i.status}) [${scope}${always}] ${i.title}\n      ${i.body}`;
        };
        const out = [];
        if (isRedistill) {
          out.push(
            `Rescanned ${res.turnsScanned} turns in ${res.sessionsScanned} session(s): ${res.newCases.length} new case(s); ` +
              `reopened ${res.reopenedCases} distilled case(s).`,
          );
        }
        out.push(
          `Distilled ${res.distilledCases} case(s) with ${res.engine}` +
            (res.autoApprove ? '.' : ' as inbox drafts (approve with: relie brain approve <id>).'),
        );
        if (res.created.length) out.push('Created:', ...res.created.map(fmt));
        if (res.updated.length) out.push('Updated:', ...res.updated.map(fmt));
        if (res.retired?.length) out.push('Retired (superseded):', ...res.retired.map((i) => `  [B#${i.id}] ${i.title}`));
        return out.join('\n') + '\n';
      }
      const cases = listBrainCases(db, { status: 'inbox', limit: 50 });
      const prompt = buildDistillPrompt(cases, listBrainItems(db, { status: 'approved', limit: 200 }));
      if (json) {
        return JSON.stringify({ count: cases.length, prompt, cases }, null, 2) + '\n';
      }
      if (!prompt) return 'No inbox cases to distill.\n';
      return `${prompt}\n`;
    }

    case 'collapse': {
      const dropLegacy = Boolean(values['drop-legacy']);
      const result = collapseLegacyKnowledge(db, { dropLegacyContent: dropLegacy });
      return json
        ? JSON.stringify(result, null, 2) + '\n'
        : `Collapsed legacy knowledge into brain_items: playbook=${result.playbook}, memories=${result.memories}, postmortems=${result.postmortems}, goalRules=${result.goalRules}${result.clearedLegacy ? ' (legacy memories/postmortems cleared)' : ''}.\n`;
    }

    case 'stats': {
      const approved = listBrainItems(db, { status: 'approved', limit: 2000 }).length;
      const inboxItems = listBrainItems(db, { status: 'inbox', limit: 2000 }).length;
      const retired = listBrainItems(db, { status: 'retired', limit: 2000 }).length;
      const inboxCases = listBrainCases(db, { status: 'inbox', limit: 2000 }).length;
      const metrics = getTurnMetricsSummary(db, 100);
      const effectiveness = getBrainEffectivenessMetrics(db, 10);
      const gateTotals = db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked,
             COALESCE(SUM(CASE WHEN blocked = 0 THEN 1 ELSE 0 END), 0) AS allowed
           FROM brain_gate_log`,
        )
        .get();
      const gateByItem = db
        .prepare(
          `SELECT
             g.item_id AS itemId,
             i.title AS title,
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN g.blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked
           FROM brain_gate_log g
           LEFT JOIN brain_items i ON i.id = g.item_id
           GROUP BY g.item_id, i.title
           ORDER BY blocked DESC, total DESC, g.item_id ASC
           LIMIT 10`,
        )
        .all();
      const gates = {
        total: Number(gateTotals?.total ?? 0),
        blocked: Number(gateTotals?.blocked ?? 0),
        allowed: Number(gateTotals?.allowed ?? 0),
        byItem: gateByItem.map((r) => ({
          itemId: r.itemId != null ? Number(r.itemId) : null,
          title: r.title ?? null,
          total: Number(r.total ?? 0),
          blocked: Number(r.blocked ?? 0),
        })),
      };
      const summary = {
        items: { approved, inbox: inboxItems, retired },
        inboxCases,
        metrics,
        effectiveness,
        gates,
      };
      if (json) return JSON.stringify(summary, null, 2) + '\n';
      const topLine =
        effectiveness.itemStats.filter((s) => s.correctedSessions > 0).length > 0
          ? 'Top corrected after injection: ' +
            effectiveness.itemStats
              .filter((s) => s.correctedSessions > 0)
              .slice(0, 3)
              .map((s) => `[B#${s.itemId}] ${s.correctedSessions}/${s.injectedSessions}`)
              .join(', ') +
            '\n'
          : '';
      const liftLines =
        effectiveness.itemStats.length > 0
          ? 'Per-rule lift:\n' +
            effectiveness.itemStats
              .map((s) => {
                const sign = s.lift > 0 ? '+' : '';
                return `  [B#${s.itemId}] ${s.title}: lift ${sign}${s.lift} (rate=${s.correctionRate}, baseline=${s.baselineRate}, ${s.correctedSessions}/${s.injectedSessions} corrected)`;
              })
              .join('\n') +
            '\n'
          : '';
      const gatesLine =
        `Gates: ${gates.blocked} blocked, ${gates.allowed} allowed (${gates.total} total)\n` +
        (gates.byItem.length > 0
          ? gates.byItem
              .map((g) => {
                const label = g.itemId != null ? `[B#${g.itemId}]${g.title ? ` ${g.title}` : ''}` : '[unattributed]';
                return `  ${label}: ${g.blocked} blocked / ${g.total} total`;
              })
              .join('\n') + '\n'
          : '');
      return (
        `Brain items: ${approved} approved, ${inboxItems} inbox, ${retired} retired\n` +
        `Correction inbox: ${inboxCases} pending case(s)\n` +
        `Turn metrics (last ${metrics.turns} turns): avg ${metrics.avgTotalTokens} tokens/turn, avg ${metrics.avgBrainItems} brain items/turn\n` +
        `Effectiveness: ${effectiveness.correctionsPerSession} corrections/session (${effectiveness.totalCases} cases across ${effectiveness.totalSessions} session(s))\n` +
        topLine +
        liftLines +
        gatesLine
      );
    }

    case 'export': {
      const scope = values.all ? 'all' : 'approved';
      const payload = exportBrain(db, { scope });
      const serialized = JSON.stringify(payload, null, 2) + '\n';
      const outPath = positionals[2];
      if (outPath) {
        const target = resolve(ctx.cwd ?? process.cwd(), outPath);
        writeFileSync(target, serialized, 'utf8');
        const label = values.all ? 'brain item(s)' : 'approved brain item(s)';
        return json
          ? JSON.stringify({ ok: true, path: target, count: payload.entries.length }, null, 2) + '\n'
          : `Exported ${payload.entries.length} ${label} to ${target}\n`;
      }
      return serialized;
    }

    case 'import': {
      const inPath = positionals[2];
      if (!inPath) throw new CliError('Usage: relie brain import <file.json> [--dry-run]');
      const target = resolve(ctx.cwd ?? process.cwd(), inPath);
      const raw = readFileSync(target, 'utf8');
      const dryRun = Boolean(values['dry-run']);
      const result = importBrain(db, raw, { dryRun });
      if (dryRun) {
        const count = result.imported ?? result.wouldImport ?? 0;
        const skipped = result.skipped ?? 0;
        return json
          ? JSON.stringify({ ...result, dryRun: true }, null, 2) + '\n'
          : `[dry-run] Would import ${count} brain item(s) (${skipped} skipped as duplicates).\n`;
      }
      return json
        ? JSON.stringify(result, null, 2) + '\n'
        : `Imported ${result.imported} approved brain item(s) (${result.skipped} skipped as duplicates).\n`;
    }

    case 'explain': {
      const decisionId = positionals[2] || values.decision || null;
      if (decisionId) {
        const explained = explainDecision(db, decisionId);
        if (!explained) {
          if (json) {
            return (
              JSON.stringify(
                { ok: false, blocked: false, found: false, decisionId, error: `Decision not found: ${decisionId}` },
                null,
                2,
              ) + '\n'
            );
          }
          throw new CliError(`Decision not found: ${decisionId}`);
        }
        const payload = { ok: true, found: true, ...explained, effectivePolicy: getAdaptivePolicy(db) };
        return json ? JSON.stringify(payload, null, 2) + '\n' : `${explained.text}\n`;
      }

      const engine = values.engine ? normalizeEngineId(String(values.engine)) : '';
      const model = values.model ? String(values.model).trim() : '';
      const effort = values.effort ? String(values.effort).trim().toLowerCase() : '';
      const override =
        values.override || (engine && model)
          ? {
              ...(engine ? { engine } : {}),
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            }
          : null;
      const decision = chooseRoute(db, {
        task: {
          ...(values.task ? { taskId: values.task } : {}),
          ...(values.role ? { role: String(values.role).trim().toLowerCase() } : {}),
          ...(values.difficulty ? { difficulty: String(values.difficulty).trim().toLowerCase() } : {}),
          ...(engine ? { engine } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        },
        override,
        persist: false,
      });
      const explained = explainDecision(db, decision);
      const effectivePolicy = getAdaptivePolicy(db);
      const payload = {
        ok: Boolean(decision.selected),
        blocked: !decision.selected,
        ...(decision.selected ? {} : { blockReason: decision.reason || 'no_eligible_route' }),
        ...explained,
        candidates: decision.candidates ?? [],
        budget: decision.budget ?? effectivePolicy.budget,
        effectivePolicy,
      };
      return json ? JSON.stringify(payload, null, 2) + '\n' : `${explained.text}\n`;
    }

    case 'policy': {
      const action = String(positionals[2] ?? 'show').trim().toLowerCase();
      if (action === 'set') {
        const patch = buildPolicyPatchFromValues(values);
        const policy = setAdaptivePolicy(db, patch);
        const payload = {
          ok: true,
          policy,
          effectiveSettings: {
            adaptive: policy,
            budget: readBudgetSettings(ctx.workspace),
            delegation: readDelegationSettings(ctx.workspace),
          },
        };
        return json
          ? JSON.stringify(payload, null, 2) + '\n'
          : `Updated adaptive policy (enabled=${policy.enabled}, strictBudget=${policy.strictBudget}, version=${policy.policyVersion}).\n`;
      }
      if (action !== 'show') {
        throw new CliError('Usage: relie brain policy [show|set] [--enable|--disable] [--max-cost <usd>] [--max-tokens <n>] [--max-duration-ms <ms>] [--max-retries <n>] [--strict-budget|--no-strict-budget] [--weights <json>] [--prior <json>]');
      }
      const policy = getAdaptivePolicy(db);
      const payload = {
        ok: true,
        policy,
        effectiveSettings: {
          adaptive: policy,
          budget: readBudgetSettings(ctx.workspace),
          delegation: readDelegationSettings(ctx.workspace),
        },
      };
      return json
        ? JSON.stringify(payload, null, 2) + '\n'
        : `Adaptive policy: enabled=${policy.enabled}, strictBudget=${policy.strictBudget}, version=${policy.policyVersion}, budget=${JSON.stringify(policy.budget)}\n`;
    }

    case 'learning': {
      const action = String(positionals[2] ?? 'status').trim().toLowerCase();
      if (action === 'on' || action === 'enable') {
        const policy = setAdaptivePolicy(db, { enabled: true });
        return json
          ? JSON.stringify({ ok: true, enabled: true, policy }, null, 2) + '\n'
          : 'Adaptive learning enabled.\n';
      }
      if (action === 'off' || action === 'disable') {
        const policy = setAdaptivePolicy(db, { enabled: false });
        return json
          ? JSON.stringify({ ok: true, enabled: false, policy }, null, 2) + '\n'
          : 'Adaptive learning disabled.\n';
      }
      if (action !== 'status') {
        throw new CliError('Usage: relie brain learning [status|on|off]');
      }
      const policy = getAdaptivePolicy(db);
      return json
        ? JSON.stringify({ ok: true, enabled: policy.enabled, policy }, null, 2) + '\n'
        : `Adaptive learning is ${policy.enabled ? 'enabled' : 'disabled'}.\n`;
    }

    case 'budget': {
      const action = String(positionals[2] ?? 'show').trim().toLowerCase();
      if (action === 'set') {
        const patch = buildPolicyPatchFromValues(values);
        const policy = setAdaptivePolicy(db, patch);
        const payload = {
          ok: true,
          budget: policy.budget,
          strictBudget: policy.strictBudget,
          policy,
          effectiveSettings: {
            budget: { ...readBudgetSettings(ctx.workspace), ...policy.budget },
            strictBudget: policy.strictBudget,
          },
        };
        return json
          ? JSON.stringify(payload, null, 2) + '\n'
          : `Updated adaptive budget: ${JSON.stringify(policy.budget)} (strict=${policy.strictBudget})\n`;
      }
      if (action !== 'show') {
        throw new CliError('Usage: relie brain budget [show|set] [--max-cost <usd>] [--max-tokens <n>] [--max-duration-ms <ms>] [--max-retries <n>] [--strict-budget|--no-strict-budget]');
      }
      const policy = getAdaptivePolicy(db);
      const workspaceBudget = readBudgetSettings(ctx.workspace);
      const payload = {
        ok: true,
        budget: policy.budget,
        strictBudget: policy.strictBudget,
        workspaceBudget,
        effectiveSettings: {
          budget: { ...workspaceBudget, ...policy.budget },
          strictBudget: policy.strictBudget,
        },
      };
      return json
        ? JSON.stringify(payload, null, 2) + '\n'
        : `Adaptive budget: ${JSON.stringify(policy.budget)} (strict=${policy.strictBudget})\n`;
    }

    case 'adaptive-stats': {
      const stats = getAdaptiveStats(db, {
        role: values.role ? String(values.role).trim().toLowerCase() : null,
        difficulty: values.difficulty ? String(values.difficulty).trim().toLowerCase() : null,
        limit: values.limit ? parseOptionalInt(values.limit, 'limit') : 2000,
      });
      if (json) return JSON.stringify({ ok: true, ...stats }, null, 2) + '\n';
      return (
        `Adaptive stats: ${stats.totalAttempts} attempt(s), ${stats.routes.length} route(s), enabled=${stats.policy.enabled}\n` +
        stats.routes
          .slice(0, 10)
          .map((r) => `  ${r.routeKey}: mean=${r.posterior.mean.toFixed(3)} (n=${r.totalCount})`)
          .join('\n') +
        (stats.routes.length > 0 ? '\n' : '')
      );
    }

    default:
      throw new CliError(
        'Usage: relie brain list|add|approve|retire|inbox|log|dismiss|distill|collapse|stats|adaptive-stats|explain|policy|learning|budget|export|import',
      );
  }
}

/**
 * Unified hook command for Claude Code, Antigravity CLI (`agy`), and OpenAI Codex CLI (`codex`):
 *   `relie hook --engine claude|agy|codex`
 * Reads JSON payload from stdin, runs PRE/GATE/POST brain logic, writes engine JSON to stdout.
 * Always fails open.
 */
export async function handleHook(db, _positionals, values, _json, ctx = {}) {
  const engine = normalizeHookEngine(values.engine || 'claude');
  if (_positionals[1] === 'review') {
    if (engine !== 'codex' || !ctx.workspace) throw new CliError('Use hook review --engine codex from a Relie workspace');
    const { args, limitation } = buildCodexHookArgs({ workspace: ctx.workspace });
    const bin = resolveCodexBin(ctx.env ?? process.env);
    if (_json) return JSON.stringify({ bin, args, limitation }) + '\n';
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CliError('Hook review requires an interactive terminal');
    process.stderr.write(limitation + '\n');
    const result = spawnSync(bin, args, { cwd: ctx.workspace, stdio: 'inherit', timeout: 300000 });
    if (result.error || result.status !== 0) throw new CliError(result.error?.message || 'Codex hook review exited unsuccessfully');
    return '';
  }
  const rawText = await readStdinText(ctx);
  let parsed = {};
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = {};
    }
  }
  const output = runBrainHook(db, {
    engine,
    rawInput: parsed,
    env: ctx?.env ?? process.env,
  });
  return JSON.stringify(output) + '\n';
}
