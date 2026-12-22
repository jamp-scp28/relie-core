import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { detectCorrectionSignal, extractUserIntent, tokenizeText } from '../src/domain/brain/nlp.mjs';

describe('brain/nlp correction false-positive filtering', () => {
  it('does not treat para, sin, or nada as negation cues', () => {
    for (const word of ['para', 'sin', 'nada']) {
      const tok = tokenizeText(`hazlo ${word} probar`);
      assert.equal(tok.hasNegation, false, `did not expect negation for "${word}"`);
    }
  });

  it('flags genuine corrections in English and Spanish', () => {
    const mustFlag = [
      'no, eso no es lo que te pedí',
      'stop, you are guessing, verify first',
      'mmm así no, hagalo bien desde cero',
      "no, that's a hacky workaround",
    ];

    for (const prompt of mustFlag) {
      const res = detectCorrectionSignal({ prompt });
      assert.equal(res.isCorrection, true, `expected correction for: ${prompt} (score=${res.score})`);
      assert.ok(res.score >= 0.45, `expected score >= 0.45 for: ${prompt} (got ${res.score})`);
    }
  });

  it('does not flag neutral openers, questions, or non-negation Spanish prepositions', () => {
    const mustNotFlag = [
      'no sé, qué opinas?',
      'no worries, continue with the next step',
      'no problem, keep going',
      'no te preocupes, sigue adelante',
      'wait, also add the docs',
      'wait, and check the readme',
      'hazlo para el repo sin tocar los tests',
      'use a workaround for the proxy',
      'use X instead of Y',
    ];

    for (const prompt of mustNotFlag) {
      for (const prevReplyTail of ['', 'Done with the previous step.']) {
        const res = detectCorrectionSignal({ prompt, prevReplyTail });
        assert.equal(
          res.isCorrection,
          false,
          `did not expect correction for: ${prompt} (prevReplyTail=${JSON.stringify(prevReplyTail)}, score=${res.score}, reasons=${res.reasons.join(',')})`,
        );
        assert.ok(res.score < 0.45, `expected score < 0.45 for: ${prompt} (got ${res.score})`);
      }
    }
  });

  it('scores a lone opener or lone negation below 0.45 without a second signal', () => {
    const loneOpener = detectCorrectionSignal({ prompt: 'wait, let me check something' });
    assert.equal(loneOpener.isCorrection, false);
    assert.ok(loneOpener.score < 0.45, `expected lone opener < 0.45, got ${loneOpener.score}`);

    const loneNegation = detectCorrectionSignal({ prompt: 'I cannot tell yet' });
    assert.equal(loneNegation.isCorrection, false);
    assert.ok(loneNegation.score < 0.45, `expected lone negation < 0.45, got ${loneNegation.score}`);
  });
});

describe('brain/nlp extractUserIntent', () => {
  it('returns empty string for empty, nullish, whitespace, or payload-only prompts', () => {
    assert.equal(extractUserIntent(''), '');
    assert.equal(extractUserIntent('   \n\t  '), '');
    assert.equal(extractUserIntent(null), '');
    assert.equal(extractUserIntent(undefined), '');

    // Fenced code only (closed and unclosed)
    assert.equal(
      extractUserIntent('```js\nfunction add(a, b) {\n  return a + b;\n}\n```'),
      '',
    );
    assert.equal(
      extractUserIntent('~~~python\ndef hello():\n    print("hi")'),
      '',
    );

    // Structured JSON only
    assert.equal(
      extractUserIntent('{\n  "user": "alice",\n  "roles": ["admin", "editor"],\n  "active": true\n}'),
      '',
    );
    assert.equal(
      extractUserIntent('[{"id":1,"name":"alpha"},{"id":2,"name":"beta"}]'),
      '',
    );

    // Log run only
    assert.equal(
      extractUserIntent([
        '2026-04-12T10:15:32.123Z INFO [server] Starting up',
        '2026-04-12T10:15:33.001Z ERROR [db] Connection refused',
        'TypeError: Cannot read properties of undefined (reading "query")',
        '    at Pool.connect (/app/src/db.mjs:44:12)',
        '    at async start (/app/src/server.mjs:18:5)',
      ].join('\n')),
      '',
    );

    // Long pasted document only
    const longDocOnly = [
      '# Quarterly Platform Architecture Review',
      '',
      'During the third quarter, the infrastructure team migrated fourteen core microservices from legacy virtual machines to managed container clusters across three regional availability zones. Average tail latency dropped by twenty-eight percent while compute utilization improved substantially across every tier.',
      '',
      'Incident response metrics also improved following the rollout of automated runbooks and structured postmortem templates. Mean time to recovery decreased from forty-seven minutes to nineteen minutes for customer-facing services.',
    ].join('\n');
    assert.equal(extractUserIntent(longDocOnly), '');
  });

  it('preserves short commands in English and Spanish including inline code and placeholders', () => {
    const cases = [
      'fix the bug',
      'run tests',
      'no, así no',
      'hazlo bien desde cero',
      'revisa `src/domain/brain/nlp.mjs`',
      'Replace {userId} in step [1] and step [2]',
      'Fix the error in login.mjs',
      'Revisa el error en producción',
    ];

    for (const cmd of cases) {
      assert.equal(extractUserIntent(cmd), cmd);
    }
  });

  it('strips fenced code blocks while preserving surrounding English and Spanish instructions', () => {
    const enPrompt = [
      'Please refactor this helper to avoid mutating the input:',
      '```js',
      'export function sortItems(items) {',
      '  return items.sort((a, b) => a.id - b.id);',
      '}',
      '```',
      'Keep the function signature unchanged.',
    ].join('\n');

    const enIntent = extractUserIntent(enPrompt);
    assert.ok(enIntent.includes('Please refactor this helper to avoid mutating the input:'));
    assert.ok(enIntent.includes('Keep the function signature unchanged.'));
    assert.ok(!enIntent.includes('sortItems'));
    assert.ok(!enIntent.includes('```'));

    const esPrompt = [
      'No, eso no es lo que te pedí:',
      '~~~ts',
      'const value: any = fetchData();',
      '~~~',
      'Tipa correctamente la respuesta sin usar `any`.',
    ].join('\n');

    const esIntent = extractUserIntent(esPrompt);
    assert.ok(esIntent.includes('No, eso no es lo que te pedí:'));
    assert.ok(esIntent.includes('Tipa correctamente la respuesta sin usar `any`.'));
    assert.ok(!esIntent.includes('fetchData'));
  });

  it('strips pretty-printed, inline, and NDJSON structured payloads while keeping instructions', () => {
    const prettyPrompt = [
      'Validate this webhook payload against our schema:',
      '{',
      '  "event": "invoice.paid",',
      '  "amount": 4900,',
      '  "customer": { "id": "cus_123", "tier": "pro" }',
      '}',
      'Return a 400 error if `customer.id` is missing.',
    ].join('\n');

    const prettyIntent = extractUserIntent(prettyPrompt);
    assert.ok(prettyIntent.includes('Validate this webhook payload against our schema:'));
    assert.ok(prettyIntent.includes('Return a 400 error if `customer.id` is missing.'));
    assert.ok(!prettyIntent.includes('invoice.paid'));
    assert.ok(!prettyIntent.includes('cus_123'));

    const inlinePrompt = 'Parsea esto: {"event":"click","ts":1700000,"meta":{"x":10}} y valida el timestamp.';
    const inlineIntent = extractUserIntent(inlinePrompt);
    assert.equal(inlineIntent, 'Parsea esto: y valida el timestamp.');
  });

  it('strips log runs and stack traces while preserving surrounding instructions', () => {
    const prompt = [
      'Why does the worker crash on startup?',
      '',
      '2026-04-12T10:15:32.123Z INFO [worker] Booting queue consumer',
      '2026-04-12T10:15:32.450Z WARN [redis] Reconnecting attempt 1',
      '2026-04-12T10:15:33.001Z ERROR [worker] Unhandled rejection',
      'Error: ECONNREFUSED 127.0.0.1:6379',
      '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1595:16)',
      '    at async connectRedis (/app/src/queue.mjs:27:9)',
      '',
      'Add a retry backoff and a unit test.',
    ].join('\n');

    const intent = extractUserIntent(prompt);
    assert.ok(intent.includes('Why does the worker crash on startup?'));
    assert.ok(intent.includes('Add a retry backoff and a unit test.'));
    assert.ok(!intent.includes('ECONNREFUSED'));
    assert.ok(!intent.includes('TCPConnectWrap'));
    assert.ok(!intent.includes('Booting queue consumer'));

    const pyPrompt = [
      'Corrige este fallo en Python:',
      'Traceback (most recent call last):',
      '  File "/app/main.py", line 18, in <module>',
      '    run_pipeline()',
      'KeyError: "missing_key"',
      'Usa `.get()` con un valor por defecto.',
    ].join('\n');

    const pyIntent = extractUserIntent(pyPrompt);
    assert.ok(pyIntent.includes('Corrige este fallo en Python:'));
    assert.ok(pyIntent.includes('Usa `.get()` con un valor por defecto.'));
    assert.ok(!pyIntent.includes('Traceback'));
    assert.ok(!pyIntent.includes('/app/main.py'));
    assert.ok(!pyIntent.includes('run_pipeline'));
    assert.ok(!pyIntent.includes('KeyError'));
  });

  it('strips long pasted document blocks (markdown, prose, email, blockquote) while preserving instructions', () => {
    const mdDocPrompt = [
      'Summarize the key risks from this spec in 3 bullet points:',
      '',
      '# Architecture Specification: Distributed Event Bus',
      '',
      'The distributed event bus provides durable, ordered message delivery across regional clusters. Producers publish events to partitioned topics, and consumers read from committed offsets with at-least-once delivery semantics under normal operating conditions.',
      '',
      '## Failure Modes',
      '',
      'Network partitions between availability zones can cause leader election delays and temporary write unavailability. Consumers that do not implement idempotent handlers may observe duplicate deliveries during broker failover.',
      '',
      'Focus especially on data loss scenarios.',
    ].join('\n');

    const mdIntent = extractUserIntent(mdDocPrompt);
    assert.ok(mdIntent.includes('Summarize the key risks from this spec in 3 bullet points:'));
    assert.ok(mdIntent.includes('Focus especially on data loss scenarios.'));
    assert.ok(!mdIntent.includes('Architecture Specification'));
    assert.ok(!mdIntent.includes('availability zones'));

    const esEmailPrompt = [
      'Resume este correo en dos líneas:',
      '',
      'De: soporte@empresa.com',
      'Para: equipo@empresa.com',
      'Asunto: Incidencia en facturación mensual',
      'Fecha: 2026-04-12',
      '',
      'Hola equipo, durante la ejecución nocturna del proceso de facturación se detectaron demoras en la conciliación de pagos internacionales debido a un cambio inesperado en el formato de respuesta del proveedor bancario.',
      '',
      'Responde en español con tono ejecutivo.',
    ].join('\n');

    const esEmailIntent = extractUserIntent(esEmailPrompt);
    assert.ok(esEmailIntent.includes('Resume este correo en dos líneas:'));
    assert.ok(esEmailIntent.includes('Responde en español con tono ejecutivo.'));
    assert.ok(!esEmailIntent.includes('soporte@empresa.com'));
    assert.ok(!esEmailIntent.includes('conciliación de pagos'));

    const blockquotePrompt = [
      'Check whether this quoted policy contradicts our FAQ:',
      '',
      '> Refunds are processed within ten business days for annual subscriptions canceled',
      '> before the renewal cutoff date. Enterprise accounts subject to custom master',
      '> service agreements follow the billing schedule defined in Exhibit B of their',
      '> executed contract rather than the self-serve portal terms.',
      '',
      'Reply with yes or no and cite the mismatch.',
    ].join('\n');

    const blockquoteIntent = extractUserIntent(blockquotePrompt);
    assert.ok(blockquoteIntent.includes('Check whether this quoted policy contradicts our FAQ:'));
    assert.ok(blockquoteIntent.includes('Reply with yes or no and cite the mismatch.'));
    assert.ok(!blockquoteIntent.includes('Exhibit B'));

    // Multi-paragraph human instructions should be preserved intact
    const multiInstr = [
      'Please refactor the auth middleware to support refresh tokens.',
      '',
      'Also make sure existing sessions stay valid during rollout and add tests for expired tokens.',
    ].join('\n');
    assert.equal(extractUserIntent(multiInstr), multiInstr);
  });

  it('handles mixed payloads combining fenced code, JSON, logs, and long pasted documents', () => {
    const mixedPrompt = [
      'Revisa por qué falla la sincronización y corrige el mapeo:',
      '',
      '```js',
      'export function mapPayload(raw) {',
      '  return raw.items.map((x) => x.code);',
      '}',
      '```',
      '',
      '{',
      '  "syncId": "sync_9981",',
      '  "items": [{ "code": "A1" }, { "code": "B2" }],',
      '  "region": "us-east-1"',
      '}',
      '',
      '2026-04-12T12:00:01.000Z INFO [sync] Starting job sync_9981',
      '2026-04-12T12:00:01.250Z ERROR [sync] TypeError: Cannot read properties of null',
      '    at mapPayload (/app/src/sync.mjs:3:14)',
      '',
      '<document>',
      'Background vendor migration notes: legacy accounts occasionally emit a null items field when no catalog entries changed since the previous checkpoint. Downstream consumers are expected to treat null as an empty list and continue processing subsequent batches without aborting the synchronization window.',
      '</document>',
      '',
      'No cambies el contrato de salida y agrega un test de regresión.',
    ].join('\n');

    const intent = extractUserIntent(mixedPrompt);
    assert.ok(intent.includes('Revisa por qué falla la sincronización y corrige el mapeo:'));
    assert.ok(intent.includes('No cambies el contrato de salida y agrega un test de regresión.'));
    assert.ok(!intent.includes('mapPayload'));
    assert.ok(!intent.includes('sync_9981'));
    assert.ok(!intent.includes('Cannot read properties'));
    assert.ok(!intent.includes('Background vendor migration notes'));
  });
});
