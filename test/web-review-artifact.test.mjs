import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { renderReviewArtifact } from '../web/public/components/review-artifact.mjs';

// Simulated DOM for h(). Drive native details toggle events explicitly.
const previous = globalThis.document;
before(() => {
  globalThis.document = {
    createTextNode: text => ({ nodeType: 3, text }),
    createElement: tag => ({
      nodeType: 1, tag, children: [], dataset: {}, events: {}, value: '',
      appendChild(child) { this.children.push(child); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(name, value) { this[name] = value; },
      addEventListener(name, handler) { this.events[name] = handler; },
      focus() { document.activeElement = this; },
    }),
  };
});
after(() => {
  if (previous === undefined) delete globalThis.document;
  else globalThis.document = previous;
});

function all(node, tag) {
  return [node.tag === tag ? node : [], ...(node.children ?? []).map(child => all(child, tag))].flat();
}
const text = node => node.text ?? node.children.map(text).join(' ').replace(/\s+/g, ' ');
const button = (root, id) => all(root, 'button').find(el => el.dataset.targetId === id);
const artifact = {
  v: 1, id: 'retry', rev: 2, provenance: 'Verified · 8 files', thesis: 'Use keys.',
  blocks: [
    { kind: 'comparison', target_id: 'choices', criteria: ['Safety', 'Cost'], recommended: 'keys',
      options: [
        { id: 'keys', label: 'Keys', values: [
          { target_id: 'keys.safety', value: 'High', evidence: 'Trace 42', assumption: 'Unique IDs' }, 'Low'] },
        { id: 'off', label: 'Disable', values: ['Medium', 'Low'] },
      ] },
    { kind: 'flow', target_id: 'path', nodes: [
      { target_id: 'send', label: 'Send' }, { target_id: 'retry_node', label: 'Retry', detail: 'Backoff' },
    ], edges: [{ from: 'send', to: 'retry_node', label: 'timeout' }] },
  ],
  risks: [{ target_id: 'writes', severity: 'critical', text: 'Duplicate writes', requires_consent: true }],
  disclosures: [{ target_id: 'trace', title: 'Trace', summary: 'Inspect the request' }],
};

test('provenance, thesis, recommendation, risks and consent stay outside disclosures', () => {
  const root = renderReviewArtifact(artifact);
  const visible = root.children.filter(child => child.tag !== 'details').map(text).join(' ');
  for (const item of ['Verified · 8 files', 'Use keys.', 'Recommended', 'critical', 'Duplicate writes', 'Consent required']) {
    assert.ok(visible.includes(item), item);
  }
  assert.equal(all(root, 'figure').length, 2);
  assert.equal(all(root, 'td').length, 4);
  assert.equal(all(root, 'td').flatMap(td => all(td, 'button')).length, 1);
  assert.match(text(root), /timeout: Retry/);
  assert.doesNotMatch(text(root), /Trace 42|Unique IDs|Backoff/);
  assert.match(text(all(root, 'summary')[0]), /Inspect the request/);
});

function toggle(section, open) {
  section.open = open;
  return section.events.toggle();
}

test('loads only on first expansion, preserves pending and resolved detail, isolates revisions', async () => {
  const calls = [];
  const pending = Promise.withResolvers();
  const loadDetail = request => { calls.push(request); return pending.promise; };
  const root = renderReviewArtifact(artifact, { loadDetail });
  const [section] = all(root, 'details');
  await toggle(section, false);
  assert.equal(calls.length, 0);
  const first = toggle(section, true);
  toggle(section, false);
  toggle(section, true);
  pending.resolve({ detail: '<script>raw trace</script>' });
  await first;
  assert.match(text(section), /<script>raw trace/);
  assert.equal(all(section, 'script').length, 0);
  toggle(section, false);
  await toggle(section, true);
  assert.deepEqual(calls, [{ artifact_id: 'retry', rev: 2, target_id: 'trace' }]);
  const next = renderReviewArtifact({ ...artifact, rev: 3 }, { loadDetail });
  await toggle(all(next, 'details')[0], true);
  assert.equal(calls[1].rev, 3);
});

test('a failed expansion is retryable', async () => {
  let count = 0;
  const root = renderReviewArtifact(artifact, { loadDetail() {
    if (++count === 1) throw Error('offline');
    return 'Recovered';
  } });
  const [section] = all(root, 'details');
  await toggle(section, true);
  assert.match(text(section), /unavailable/);
  await all(section, 'button')[0].events.click();
  assert.match(text(section), /Recovered/);
  assert.equal(count, 2);
});

test('cell and node notes follow declared targets after reordering, and can be removed', () => {
  let notes = [];
  const onNotesChange = next => { notes = next; };
  const root = renderReviewArtifact(artifact, { onNotesChange });
  function edit(id, value) {
    button(root, id).events.click();
    const [input] = all(root, 'textarea');
    input.value = value;
    input.events.input();
  }
  edit('keys.safety', 'Check billing');
  assert.match(text(root), /Trace 42.*Unique IDs/);
  edit('retry_node', 'Limit attempts');
  assert.match(text(root), /Backoff/);
  assert.deepEqual(notes, [
    { target_id: 'keys.safety', text: 'Check billing' },
    { target_id: 'retry_node', text: 'Limit attempts' },
  ]);
  const reordered = structuredClone(artifact);
  reordered.blocks[0].options.reverse();
  reordered.blocks[1].nodes.reverse();
  const next = renderReviewArtifact(reordered, { notes, onNotesChange });
  for (const note of notes) {
    const trigger = button(next, note.target_id);
    trigger.events.click();
    assert.equal(all(next, 'textarea')[0].value, note.text);
    all(next, 'section')[0].events.keydown({ key: 'Escape', stopPropagation() {}, preventDefault() {} });
    assert.equal(document.activeElement, trigger);
    assert.equal(all(next, 'textarea').length, 0);
  }
  edit('keys.safety', ' ');
  assert.deepEqual(notes, [{ target_id: 'retry_node', text: 'Limit attempts' }]);
});

test('semantic change, metric and compact bullet blocks', () => {
  const diff = { kind: 'diff', target_id: 'code', before: 'retry()', after: 'retry(key)' };
  const metrics = { kind: 'metrics', target_id: 'stats', items: [{ target_id: 'errors', label: 'Errors', value: 0 }] };
  const root = renderReviewArtifact({ ...artifact, blocks: [diff, metrics] });
  assert.match(text(all(root, 'del')[0]), /retry\(\)/);
  assert.match(text(all(root, 'ins')[0]), /retry\(key\)/);
  assert.equal(text(all(root, 'dt')[0]), 'Errors');
  assert.equal(text(button(root, 'errors')), '0');
  const bullets = { kind: 'bullets', target_id: 'facts', items: ['a', 'b', 'c', 'd', 'e'] };
  assert.equal(all(renderReviewArtifact({ ...artifact, blocks: [bullets] }), 'li').length, 4);
});

test('sectioned replies format emphasis, safe links and code without enabling raw HTML', () => {
  const root = renderReviewArtifact({
    id:'demo',rev:1,thesis:'**Verified** [preview](C:/work/test.png)',
    blocks:[{kind:'bullets',items:['**Results** with `code`','<script>bad</script> [unsafe](javascript:alert(1))']}],
  });
  const html = all(root,'span').map(n => n.innerHTML).join('');
  assert.match(html, /<strong>Verified<\/strong>/);
  assert.match(html, /href="file:\/\/\/C:\/work\/test.png"/);
  assert.match(html, /<strong>Results<\/strong> with <code>code<\/code>/);
  assert.doesNotMatch(html, /<script>|javascript:/);
});
