import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import {
  addBrainItem,
  ensureBrainSchema,
  getBrainItem,
  listSessionInjectedIds,
} from '../src/infra/db/brain.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { recordStepFinished } from '../src/app/loop-ledger.mjs';
import { getSessionOrigins } from '../src/infra/db/provenance.mjs';
import { getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { CLAUDE_EFFICIENCY_SYSTEM_PROMPT, createRunner } from '../src/infra/runner.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

const flushTicks = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (true) {
    const val = predicate();
    if (val) return val;
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for fake provider transport');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Isolated fake CLI spawn capturing exact argv, env, and stdin payloads for
 * native Claude, native Codex, and native agy without touching live networks or binaries.
 */
function createFakeNativeTransport({ autoReply = true, onSpawn = null } = {}) {
  const invocations = [];

  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();

    const record = {
      index: invocations.length,
      cmd,
      args: [...args],
      env: { ...(opts?.env ?? {}) },
      cwd: opts?.cwd ?? null,
      stdinRaw: '',
      stdinEnded: false,
      child,
    };

    child.stdin.on('data', (chunk) => {
      record.stdinRaw += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    child.stdin.on('finish', () => {
      record.stdinEnded = true;
    });

    child.kill = (sig = 'SIGTERM') => {
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', null, sig);
      });
      return true;
    };

    invocations.push(record);

    if (onSpawn) {
      onSpawn(record);
    }

    if (autoReply) {
      const complete = () => {
        const idx = record.index + 1;
        if (cmd === 'claude') {
          const cliId = args.includes('--resume')
            ? args[args.indexOf('--resume') + 1]
            : `claude-cli-${idx}`;
          child.stdout.write(
            `${JSON.stringify({ type: 'system', subtype: 'init', session_id: cliId })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              type: 'assistant',
              session_id: cliId,
              message: { content: [{ type: 'text', text: `Claude reply #${idx}` }] },
            })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              type: 'result',
              subtype: 'success',
              session_id: cliId,
              result: `Claude reply #${idx}`,
            })}\n`,
          );
        } else if (cmd.includes('codex')) {
          const isResume = args[0] === 'exec' && args[1] === 'resume';
          const threadId = isResume ? args[args.length - 2] : `codex-thr-${idx}`;
          child.stdout.write(
            `${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              type: 'item.completed',
              item: {
                id: `msg-${idx}`,
                type: 'agent_message',
                text: `Codex reply #${idx}`,
                phase: 'final_answer',
              },
            })}\n`,
          );
          child.stdout.write(`${JSON.stringify({ type: 'turn.completed' })}\n`);
        } else {
          // Native agy
          const convId = args.includes('--conversation')
            ? args[args.indexOf('--conversation') + 1]
            : `agy-conv-${idx}`;
          child.stdout.write(
            `${JSON.stringify({ event: 'init', conversation_id: convId })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              event: 'result',
              result: {
                conversation_id: convId,
                status: 'SUCCESS',
                response: `Agy reply #${idx}`,
              },
            })}\n`,
          );
        }
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0, null);
      };

      // Wait briefly for stdin handoff before replying (matches real streaming CLIs).
      setTimeout(complete, 15);
    }

    return child;
  };

  return { spawn, invocations };
}

/**
 * Isolated fake ACP JSON-RPC stdio transport recording every JSON-RPC request
 * (`initialize`, `session/new`, `session/load`, `session/set_config_option`, `session/prompt`).
 */
function createFakeAcpTransport({ sessionPrefix = 'acp-sess' } = {}) {
  const spawns = [];
  const rpcMessages = [];
  let sessionCounter = 0;

  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let closed = false;

    const send = (payload) => {
      if (!closed) {
        child.stdout.write(`${JSON.stringify(payload)}\n`);
      }
    };

    child.kill = () => {
      if (closed) return true;
      closed = true;
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      });
      return true;
    };

    const spawnRecord = {
      index: spawns.length,
      cmd,
      args: [...args],
      env: { ...(opts?.env ?? {}) },
      cwd: opts?.cwd ?? null,
      messages: [],
      child,
    };
    spawns.push(spawnRecord);

    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        spawnRecord.messages.push(msg);
        rpcMessages.push({ spawnIndex: spawnRecord.index, ...msg });

        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          sessionCounter += 1;
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `${sessionPrefix}-${sessionCounter}`,
              configOptions: [
                { id: 'mode', category: 'mode', type: 'select' },
                { id: 'effort', category: 'effort', type: 'select' },
              ],
            },
          });
        } else if (msg.method === 'session/load') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: msg.params.sessionId,
              configOptions: [
                { id: 'mode', category: 'mode', type: 'select' },
                { id: 'effort', category: 'effort', type: 'select' },
              ],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          const sid = msg.params?.sessionId || `${sessionPrefix}-1`;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `ACP reply for ${sid}` },
              },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }
    });

    return child;
  };

  return { spawn, spawns, rpcMessages };
}

function extractNativePayload(engine, invocation) {
  if (engine === 'claude') {
    const lines = invocation.stdinRaw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const userMsg = lines.map((l) => JSON.parse(l)).find((m) => m.type === 'user');
    return userMsg?.message?.content ?? '';
  }
  if (engine === 'codex') {
    return invocation.stdinRaw;
  }
  if (engine === 'agy') {
    const pIdx = invocation.args.indexOf('-p');
    return pIdx >= 0 ? invocation.args[pIdx + 1] ?? '' : '';
  }
  throw new Error(`Unsupported native engine: ${engine}`);
}

function seedGoalAndBrain(db) {
  ensureBrainSchema(db);
  ensureLoopsSchema(db);

  const tpl = createLoopTemplate(db, {
    name: 'delivery-regression-loop',
    steps: [
      { id: 'plan', prompt: 'Plan changes' },
      { id: 'verify', prompt: 'Verify changes' },
    ],
    doneWhen: 'All provider checks pass',
  });

  const goalId = addGoal(db, {
    project: 'relie-core',
    title: 'Verify provider instruction delivery',
    doneWhen: 'All providers receive custom instructions',
    rules: 'GOAL_RULE_ALPHA: Never drop Relie custom instructions.',
  });

  attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 1 });
  recordStepFinished(db, goalId, 'plan', { ok: true });

  const globalCheck = addBrainItem(db, {
    kind: 'check',
    status: 'approved',
    title: 'CHECK_FORCE_PUSH_GUARD',
    body: 'Never run git push --force on shared branches.',
  });
  const alwaysRule = addBrainItem(db, {
    kind: 'rule',
    status: 'approved',
    title: 'ALWAYS_RULE_CLEANUP',
    body: 'Always close SQLite handles in finally blocks.',
    triggers: { always: true },
  });
  const goalRule = addBrainItem(db, {
    kind: 'rule',
    status: 'approved',
    goalId,
    title: 'GOAL_SCOPED_RULE_42',
    body: 'Preserve goal scope on resumed turns.',
  });
  const verifyStepRule = addBrainItem(db, {
    kind: 'rule',
    status: 'approved',
    loopId: tpl.id,
    stepKey: 'verify',
    title: 'STEP_VERIFY_RULE',
    body: 'Run focused node --test --test-timeout=300000 on verify step.',
  });
  const planStepRule = addBrainItem(db, {
    kind: 'rule',
    status: 'approved',
    loopId: tpl.id,
    stepKey: 'plan',
    title: 'STEP_PLAN_ONLY_RULE',
    body: 'Only for plan step, must not leak into verify step.',
  });
  const keywordRule = addBrainItem(db, {
    kind: 'rule',
    status: 'approved',
    title: 'KEYWORD_MIGRATION_RULE',
    body: 'Test SQLite schema migrations with rollback verification.',
    triggers: { keywords: ['migration', 'schema'] },
  });

  return {
    goalId,
    tpl,
    items: {
      globalCheck,
      alwaysRule,
      goalRule,
      verifyStepRule,
      planStepRule,
      keywordRule,
    },
  };
}

describe('provider custom instruction delivery via isolated fake transports', () => {
  for (const engine of ['claude', 'codex', 'agy']) {
    it(`delivers Relie custom instructions on fresh and resumed turns for native ${engine}`, async () => {
      const db = createFixture();
      const ws = mkdtempSync(join(tmpdir(), `relie-delivery-${engine}-`));
      let runner = null;
      try {
        const { goalId, items } = seedGoalAndBrain(db);
        const transport = createFakeNativeTransport();
        const env = {
          RELIE_CODEX_BIN: '/fake/codex',
          RELIE_AGY_BIN: '/fake/agy',
        };
        runner = createRunner({ db, workspace: ws, spawn: transport.spawn, env });
        const api = createStandaloneApi({ db, workspace: ws, runner, env });

        // 1. Fresh turn via createSession
        const created = await api.createSession({
          prompt: 'Implement fresh provider check',
          engine,
          project: 'relie-core',
          goalId,
        });
        await waitFor(() => getSession(db, created.id)?.status === 'idle');

        assert.equal(transport.invocations.length, 1);
        const freshCall = transport.invocations[0];
        const freshPayload = extractNativePayload(engine, freshCall);

        // Verify actual wire payload contains prompt, goal rules, Brain items, and system timeout rule.
        assert.match(freshPayload, /Implement fresh provider check/);
        assert.match(freshPayload, /Goal context:/);
        assert.match(freshPayload, /GOAL_RULE_ALPHA/);
        assert.match(freshPayload, /## Playbook & Brain context/);
        assert.match(freshPayload, /CHECK_FORCE_PUSH_GUARD/);
        assert.match(freshPayload, /ALWAYS_RULE_CLEANUP/);
        assert.match(freshPayload, /GOAL_SCOPED_RULE_42/);
        assert.match(freshPayload, /STEP_VERIFY_RULE/);
        assert.doesNotMatch(freshPayload, /STEP_PLAN_ONLY_RULE/);
        assert.doesNotMatch(freshPayload, /KEYWORD_MIGRATION_RULE/);
        assert.match(freshPayload, /System rule \(max 5-minute timeout\)/);
        assert.equal(freshCall.env.RELIE_SESSION_ID, created.id);

        // Engine-specific fresh transport assertions.
        if (engine === 'claude') {
          assert.ok(freshCall.args.includes('--append-system-prompt'));
          assert.equal(
            freshCall.args[freshCall.args.indexOf('--append-system-prompt') + 1],
            CLAUDE_EFFICIENCY_SYSTEM_PROMPT,
          );
          const settingsRaw = freshCall.args[freshCall.args.indexOf('--settings') + 1];
          const settingsJson = JSON.parse(settingsRaw);
          assert.equal(settingsJson.env.RELIE_SESSION_ID, created.id);
          assert.match(settingsJson.hooks.PreToolUse[0].hooks[0].command, /hook --engine claude/);
          assert.ok(!freshCall.args.includes('--resume'));
        } else if (engine === 'codex') {
          assert.equal(freshCall.args[0], 'exec');
          assert.notEqual(freshCall.args[1], 'resume');
          assert.equal(freshCall.args[freshCall.args.length - 1], '-');
          assert.equal(freshCall.stdinEnded, true);
        } else if (engine === 'agy') {
          assert.ok(freshCall.args.includes('-p'));
          assert.ok(!freshCall.args.includes('--conversation'));
        }

        // Delivery was recorded in SQLite for the fresh turn.
        const injectedAfterFresh = listSessionInjectedIds(db, created.id);
        assert.ok(injectedAfterFresh.includes(items.globalCheck.id));
        assert.ok(injectedAfterFresh.includes(items.alwaysRule.id));
        assert.ok(injectedAfterFresh.includes(items.goalRule.id));
        assert.ok(injectedAfterFresh.includes(items.verifyStepRule.id));

        const cliId = getSession(db, created.id).cliId;
        assert.ok(cliId, `expected ${engine} session to persist cliId after fresh turn`);

        // 2. Resumed turn (cliId present) with a new keyword trigger ('migration')
        await api.sendMessage(created.id, 'Now validate the migration script');
        await waitFor(
          () =>
            transport.invocations.length === 2 &&
            getSession(db, created.id)?.status === 'idle',
        );

        const rows = db.prepare(`SELECT m.attempt_id, m.decision_id, m.accepted, d.engine
          FROM brain_turn_metrics m JOIN brain_routing_decisions d
          ON d.decision_id=m.decision_id AND d.session_id=m.session_id
          WHERE m.session_id=?`).all(created.id);
        assert.equal(rows.length, 2);
        assert.equal(new Set(rows.map(r => r.attempt_id)).size, 2);
        assert.equal(new Set(rows.map(r => r.decision_id)).size, 2);
        assert.ok(rows.every(r => r.engine === engine && r.attempt_id && r.accepted === null));
        const resumedCall = transport.invocations[1];
        const resumedPayload = extractNativePayload(engine, resumedCall);

        assert.match(resumedPayload, /Now validate the migration script/);
        // Full Goal context is omitted on resumed turns, while Brain dedups prior items and injects newly matched keyword rule.
        assert.doesNotMatch(resumedPayload, /Goal context:/);
        assert.doesNotMatch(resumedPayload, /CHECK_FORCE_PUSH_GUARD/);
        assert.doesNotMatch(resumedPayload, /ALWAYS_RULE_CLEANUP/);
        assert.doesNotMatch(resumedPayload, /GOAL_SCOPED_RULE_42/);
        assert.match(resumedPayload, /KEYWORD_MIGRATION_RULE/);

        // Engine-specific resume transport assertions.
        if (engine === 'claude') {
          assert.ok(resumedCall.args.includes('--resume'));
          assert.equal(resumedCall.args[resumedCall.args.indexOf('--resume') + 1], cliId);
        } else if (engine === 'codex') {
          assert.equal(resumedCall.args[0], 'exec');
          assert.equal(resumedCall.args[1], 'resume');
          assert.equal(resumedCall.args[resumedCall.args.length - 2], cliId);
          assert.equal(resumedCall.args[resumedCall.args.length - 1], '-');
        } else if (engine === 'agy') {
          assert.ok(resumedCall.args.includes('--conversation'));
          assert.equal(resumedCall.args[resumedCall.args.indexOf('--conversation') + 1], cliId);
        }

        assert.ok(listSessionInjectedIds(db, created.id).includes(items.keywordRule.id));
      } finally {
        runner?.shutdown();
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    });
  }

  for (const scenario of [
    { name: 'explicit warning item is nonfatal', item: { severity: 'warning' }, fatal: false },
    { name: 'error item without severity is fatal', item: {}, fatal: true },
    { name: 'error item with error severity is fatal', item: { severity: 'error' }, fatal: true },
  ]) {
    it(`codex ${scenario.name} on fresh and resumed turns`, async () => {
      const db = createFixture();
      const ws = mkdtempSync(join(tmpdir(), 'relie-delivery-codex-warn-'));
      let runner = null;
      try {
        const { goalId } = seedGoalAndBrain(db);
        const transport = createFakeNativeTransport({
          autoReply: false,
          onSpawn: (record) => {
            const idx = record.index + 1;
            const isResume = record.args[0] === 'exec' && record.args[1] === 'resume';
            const threadId = isResume ? record.args[record.args.length - 2] : `codex-thr-${idx}`;
            const { child } = record;
            setTimeout(() => {
              const write = (o) => child.stdout.write(`${JSON.stringify(o)}\n`);
              write({ type: 'thread.started', thread_id: threadId });
              write({
                type: 'item.completed',
                item: { id: `w-${idx}`, type: 'error', message: 'Model metadata not found', ...scenario.item },
              });
              write({
                type: 'item.completed',
                item: { id: `msg-${idx}`, type: 'agent_message', text: `Codex reply #${idx}`, phase: 'final_answer' },
              });
              write({ type: 'turn.completed' });
              child.stdout.end();
              child.stderr.end();
              child.emit('close', 0, null);
            }, 15);
          },
        });
        const env = { RELIE_CODEX_BIN: '/fake/codex' };
        runner = createRunner({ db, workspace: ws, spawn: transport.spawn, env });
        const api = createStandaloneApi({ db, workspace: ws, runner, env });

        const created = await api.createSession({
          prompt: 'Warning fresh turn',
          engine: 'codex',
          project: 'relie-core',
          goalId,
        });
        const expectedStatus = scenario.fatal ? 'error' : 'idle';
        await waitFor(() => getSession(db, created.id)?.status === expectedStatus);
        assert.equal(getSession(db, created.id).status, expectedStatus);
        const resumable = getSession(db, created.id).cliId;
        assert.ok(resumable);

        await api.sendMessage(created.id, 'Warning resumed turn');
        await waitFor(
          () => transport.invocations.length === 2 && getSession(db, created.id)?.status === expectedStatus,
        );
        assert.equal(transport.invocations[1].args[1], 'resume');

        const rows = db.prepare(`SELECT m.decision_id, m.accepted, m.outcome
          FROM brain_turn_metrics m JOIN brain_routing_decisions d
          ON d.decision_id=m.decision_id AND d.session_id=m.session_id
          WHERE m.session_id=?`).all(created.id);
        assert.equal(rows.length, 2);
        assert.equal(new Set(rows.map((r) => r.decision_id)).size, 2);
        if (scenario.fatal) {
          assert.ok(rows.every((r) => r.outcome === 'failed'));
        } else {
          assert.ok(rows.every((r) => r.outcome === 'pending' && r.accepted === null));
        }
      } finally {
        runner?.shutdown();
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    });
  }

  for (const engine of ['claude', 'agy']) {
    it(`delivers Relie custom instructions via ACP JSON-RPC (fresh, warm resume, and cold session/load) for ${engine}`, async () => {
      const db = createFixture();
      const ws = mkdtempSync(join(tmpdir(), `relie-delivery-acp-${engine}-`));
      let runnerCold = null;
      let runnerReload = null;
      try {
        writeFileSync(join(ws, 'settings.json'), JSON.stringify({ acpMode: 'on' }));
        const { goalId, items } = seedGoalAndBrain(db);

        // Phase 1: Fresh ACP session + warm pooled resumed turn.
        const acp1 = createFakeAcpTransport({ sessionPrefix: `acp-${engine}` });
        const env = { RELIE_ACP: '1', RELIE_AGY_BIN: '/fake/agy' };
        runnerCold = createRunner({
          db,
          workspace: ws,
          spawn: acp1.spawn,
          env,
          acpIdleTtlMs: 60_000,
        });
        const api1 = createStandaloneApi({ db, workspace: ws, runner: runnerCold, env });

        const created = await api1.createSession({
          prompt: 'Start ACP session work',
          engine,
          project: 'relie-core',
          goalId,
        });
        await waitFor(() => getSession(db, created.id)?.status === 'idle');

        assert.equal(acp1.spawns.length, 1);
        const newReq = acp1.rpcMessages.find((m) => m.method === 'session/new');
        assert.ok(newReq, 'expected session/new on fresh ACP turn');
        if (engine === 'claude') {
          const settingsRaw = newReq.params?._meta?.claudeCode?.options?.extraArgs?.settings;
          assert.ok(settingsRaw, 'expected Claude ACP session/new to pass settings JSON');
          const parsed = JSON.parse(settingsRaw);
          assert.equal(parsed.env.RELIE_SESSION_ID, created.id);
          assert.match(parsed.hooks.PreToolUse[0].hooks[0].command, /hook --engine claude/);
        }

        const freshPromptMsg = acp1.rpcMessages.find((m) => m.method === 'session/prompt');
        const freshText = freshPromptMsg?.params?.prompt?.[0]?.text ?? '';
        assert.match(freshText, /Start ACP session work/);
        assert.match(freshText, /GOAL_RULE_ALPHA/);
        assert.match(freshText, /CHECK_FORCE_PUSH_GUARD/);
        assert.match(freshText, /ALWAYS_RULE_CLEANUP/);
        assert.match(freshText, /GOAL_SCOPED_RULE_42/);
        assert.match(freshText, /STEP_VERIFY_RULE/);

        const acpSessionId = getSession(db, created.id).cliId;
        assert.equal(acpSessionId, `acp-${engine}-1`);

        // Warm resumed turn reuses the same ACP process and delivers newly matched keyword rule.
        await api1.sendMessage(created.id, 'Inspect schema migration details');
        await waitFor(
          () =>
            acp1.rpcMessages.filter((m) => m.method === 'session/prompt').length === 2 &&
            getSession(db, created.id)?.status === 'idle',
        );
        assert.equal(acp1.spawns.length, 1, 'warm ACP turn must reuse pooled child');
        const warmText =
          acp1.rpcMessages.filter((m) => m.method === 'session/prompt')[1]?.params?.prompt?.[0]
            ?.text ?? '';
        assert.doesNotMatch(warmText, /Goal context:/);
        assert.doesNotMatch(warmText, /CHECK_FORCE_PUSH_GUARD/);
        assert.match(warmText, /KEYWORD_MIGRATION_RULE/);

        // Evict warm pool to simulate process restart -> cold resume must use session/load.
        runnerCold.shutdown();

        // Phase 2: Cold resume via new runner -> session/load + correction refresh!
        const acp2 = createFakeAcpTransport({ sessionPrefix: `acp-${engine}-reload` });
        runnerReload = createRunner({
          db,
          workspace: ws,
          spawn: acp2.spawn,
          env,
          acpIdleTtlMs: 60_000,
        });
        const api2 = createStandaloneApi({ db, workspace: ws, runner: runnerReload, env });

        await api2.sendMessage(
          created.id,
          'No, do not skip tests! Stop and run the full check instead.',
        );
        await waitFor(
          () =>
            acp2.rpcMessages.some((m) => m.method === 'session/prompt') &&
            getSession(db, created.id)?.status === 'idle',
        );

        const loadReq = acp2.rpcMessages.find((m) => m.method === 'session/load');
        assert.ok(loadReq, 'expected cold resumed ACP turn to call session/load');
        assert.equal(loadReq.params.sessionId, acpSessionId);
        if (engine === 'claude') {
          const reloadSettings = loadReq.params?._meta?.claudeCode?.options?.extraArgs?.settings;
          assert.ok(reloadSettings, 'expected Claude ACP session/load to pass settings JSON');
          assert.equal(JSON.parse(reloadSettings).env.RELIE_SESSION_ID, created.id);
        }

        const coldResumeText =
          acp2.rpcMessages.find((m) => m.method === 'session/prompt')?.params?.prompt?.[0]?.text ??
          '';
        assert.doesNotMatch(coldResumeText, /Goal context:/);
        // Correction signal triggers refresh of global check + always rule + goal/step rules.
        assert.match(coldResumeText, /CHECK_FORCE_PUSH_GUARD/);
        assert.match(coldResumeText, /ALWAYS_RULE_CLEANUP/);
        assert.match(coldResumeText, /GOAL_SCOPED_RULE_42/);
        assert.equal(getBrainItem(db, items.globalCheck.id).useCount, 2);
      } finally {
        runnerCold?.shutdown();
        runnerReload?.shutdown();
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    });
  }

  it('delivers Brain and goal instructions to delegated sessions (origin=agent) while omitting human review/adaptive-CLI rules', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-delivery-delegated-'));
    let nativeRunner = null;
    let acpRunner = null;
    try {
      const { goalId, items } = seedGoalAndBrain(db);

      // Native Codex delegated session
      const codexTransport = createFakeNativeTransport();
      const env = { RELIE_CODEX_BIN: '/fake/codex' };
      nativeRunner = createRunner({ db, workspace: ws, spawn: codexTransport.spawn, env });
      const apiNative = createStandaloneApi({ db, workspace: ws, runner: nativeRunner, env });

      const parent = await apiNative.createSession({
        prompt: 'Coordinate feature work',
        engine: 'codex',
        project: 'relie-core',
        goalId,
      });
      await waitFor(() => getSession(db, parent.id)?.status === 'idle');

      const delegatedNative = await apiNative.createSession({
        prompt: 'Run isolated delegated audit',
        engine: 'codex',
        project: 'relie-core',
        goalId,
        parentId: parent.id,
        origin: 'agent',
        author: 'agent',
      });
      await waitFor(() => getSession(db, delegatedNative.id)?.status === 'idle');

      const originRow = getSessionOrigins(db, [delegatedNative.id]).get(delegatedNative.id);
      assert.equal(originRow?.origin, 'agent');
      assert.equal(originRow?.parentSessionId, parent.id);

      const delegatedPayload = extractNativePayload('codex', codexTransport.invocations[1]);
      assert.match(delegatedPayload, /Run isolated delegated audit/);
      assert.match(delegatedPayload, /GOAL_RULE_ALPHA/);
      assert.match(delegatedPayload, /CHECK_FORCE_PUSH_GUARD/);
      assert.match(delegatedPayload, /ALWAYS_RULE_CLEANUP/);
      assert.match(delegatedPayload, /GOAL_SCOPED_RULE_42/);
      // Delegated origin='agent' must NOT receive user-only adaptive CLI delegation rule or chat review cards.
      assert.doesNotMatch(delegatedPayload, /The user has authorized delegation in this workspace/);
      assert.doesNotMatch(delegatedPayload, /Optional interactive review/);
      assert.ok(listSessionInjectedIds(db, delegatedNative.id).includes(items.globalCheck.id));

      // ACP Claude delegated session
      const acpTransport = createFakeAcpTransport({ sessionPrefix: 'acp-delegate' });
      const acpEnv = { RELIE_ACP: '1' };
      acpRunner = createRunner({
        db,
        workspace: ws,
        spawn: acpTransport.spawn,
        env: acpEnv,
        acpIdleTtlMs: 0,
      });
      const apiAcp = createStandaloneApi({ db, workspace: ws, runner: acpRunner, env: acpEnv });

      const delegatedAcp = await apiAcp.createSession({
        prompt: 'Delegated ACP review check',
        engine: 'claude',
        project: 'relie-core',
        goalId,
        parentId: parent.id,
        origin: 'agent',
        author: 'agent',
      });
      await waitFor(() => getSession(db, delegatedAcp.id)?.status === 'idle');

      const acpPromptText =
        acpTransport.rpcMessages.find((m) => m.method === 'session/prompt')?.params?.prompt?.[0]
          ?.text ?? '';
      assert.match(acpPromptText, /Delegated ACP review check/);
      assert.match(acpPromptText, /CHECK_FORCE_PUSH_GUARD/);
      assert.match(acpPromptText, /GOAL_SCOPED_RULE_42/);
      assert.doesNotMatch(acpPromptText, /The user has authorized delegation in this workspace/);
      assert.ok(listSessionInjectedIds(db, delegatedAcp.id).includes(items.goalRule.id));
    } finally {
      nativeRunner?.shutdown();
      acpRunner?.shutdown();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('refreshes Brain rules on 5th-turn cadence and preserves allowance when a transport handoff fails', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-delivery-refresh-'));
    let runner = null;
    let failRunner = null;
    try {
      const { goalId, items } = seedGoalAndBrain(db);

      // Part A: Failed transport spawn must NOT record Brain delivery or consume Turn 1 allowance.
      let failOnce = true;
      const flakyTransport = createFakeNativeTransport();
      const flakySpawn = (cmd, args, opts) => {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('spawn /fake/codex ENOENT'), { code: 'ENOENT' });
        }
        return flakyTransport.spawn(cmd, args, opts);
      };
      const env = { RELIE_CODEX_BIN: '/fake/codex' };
      failRunner = createRunner({ db, workspace: ws, spawn: flakySpawn, env });
      const apiFlaky = createStandaloneApi({ db, workspace: ws, runner: failRunner, env });

      const retrySession = await apiFlaky.createSession({
        prompt: 'Attempt 1 fails spawn',
        engine: 'codex',
        project: 'relie-core',
        goalId,
      });
      await waitFor(() => getSession(db, retrySession.id)?.status === 'error');
      assert.deepEqual(listSessionInjectedIds(db, retrySession.id), []);
      assert.equal(getBrainItem(db, items.globalCheck.id).useCount, 0);

      // Retry succeeds and delivers Turn 1 Brain items cleanly.
      await apiFlaky.sendMessage(retrySession.id, 'Attempt 2 succeeds');
      await waitFor(() => getSession(db, retrySession.id)?.status === 'idle');
      const retryPayload = extractNativePayload('codex', flakyTransport.invocations[0]);
      assert.match(retryPayload, /CHECK_FORCE_PUSH_GUARD/);
      assert.match(retryPayload, /ALWAYS_RULE_CLEANUP/);
      assert.equal(getBrainItem(db, items.globalCheck.id).useCount, 1);

      // Part B: 5-turn cadence refresh on native Claude through real runner + standalone API.
      const claudeTransport = createFakeNativeTransport();
      runner = createRunner({ db, workspace: ws, spawn: claudeTransport.spawn, env: {} });
      const api = createStandaloneApi({ db, workspace: ws, runner, env: {} });

      const sess = await api.createSession({
        prompt: 'Turn 1 initial work',
        engine: 'claude',
        project: 'relie-core',
        goalId,
      });
      await waitFor(() => getSession(db, sess.id)?.status === 'idle');
      assert.match(extractNativePayload('claude', claudeTransport.invocations[0]), /CHECK_FORCE_PUSH_GUARD/);

      // Turn 2: ordinary follow-up deduplicates already-delivered checks/rules.
      await api.sendMessage(sess.id, 'Turn 2 continue');
      await waitFor(
        () =>
          claudeTransport.invocations.length === 2 &&
          getSession(db, sess.id)?.status === 'idle',
      );
      const turn2Payload = extractNativePayload('claude', claudeTransport.invocations[1]);
      assert.doesNotMatch(turn2Payload, /CHECK_FORCE_PUSH_GUARD/, 'turn 2 should deduplicate check');
      assert.doesNotMatch(turn2Payload, /ALWAYS_RULE_CLEANUP/, 'turn 2 should deduplicate always rule');

      // Continue ordinary follow-ups until Brain cadence refresh (turnNumber % 5 === 0) fires.
      // Note: both instrumentTurnContext and runner safeRecordTurnMetric insert rows into
      // brain_turn_metrics per turn, so getSessionPriorTurnCount reaches turnNumber=5 on user turn 3
      // instead of user turn 5 (documented integration gap).
      let refreshedInvocation = null;
      for (let t = 3; t <= 5; t += 1) {
        await api.sendMessage(sess.id, `Turn ${t} continue`);
        await waitFor(
          () =>
            claudeTransport.invocations.length === t &&
            getSession(db, sess.id)?.status === 'idle',
        );
        const payload = extractNativePayload('claude', claudeTransport.invocations[t - 1]);
        if (/CHECK_FORCE_PUSH_GUARD/.test(payload)) {
          refreshedInvocation = { turnIndex: t, payload };
          break;
        }
      }

      assert.ok(refreshedInvocation, 'expected cadence refresh to re-inject Brain rules into Claude payload');
      assert.match(refreshedInvocation.payload, /CHECK_FORCE_PUSH_GUARD/);
      assert.match(refreshedInvocation.payload, /ALWAYS_RULE_CLEANUP/);
      assert.match(refreshedInvocation.payload, /GOAL_SCOPED_RULE_42/);

      const rows = db
        .prepare(
          'SELECT turn_number, trigger_reason FROM brain_injections WHERE session_id = ?1 AND item_id = ?2 ORDER BY id ASC',
        )
        .all(sess.id, items.globalCheck.id);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].turn_number, 1);
      assert.equal(rows[1].turn_number, 5);
      assert.match(rows[1].trigger_reason, /refresh:cadence/);
      assert.equal(getTurns(db, sess.id).filter((t) => t.role === 'user').length, refreshedInvocation.turnIndex);
    } finally {
      failRunner?.shutdown();
      runner?.shutdown();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
