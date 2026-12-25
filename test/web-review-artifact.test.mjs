import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { renderReviewArtifact, renderReviewBlock } from '../web/public/components/review-artifact.mjs';
import { sectionToBlock } from '../web/public/lib/reply-sections.mjs';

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
const target = (root, id) => [...all(root, 'button'), ...all(root, 'g')].find(el => el.dataset.targetId === id);
const hasClass = (el, cls) => String(el?.className ?? el?.class ?? '').split(/\s+/).includes(cls);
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
  assert.match(text(all(root, 'p').find(el => hasClass(el, 'review-hint'))), /Click any item to comment/);
  assert.ok(all(root, 'span').some(el => hasClass(el, 'diagram-comment-badge') && text(el) === 'Comment'));
  assert.equal(button(root, 'keys.safety').title, 'Comment');
  const flowSvg = all(root, 'svg').find(el => hasClass(el, 'diagram-svg--flow'));
  assert.ok(flowSvg, 'flow renders as layered SVG');
  assert.match(text(flowSvg), /timeout/);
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
    target(root, id).events.click();
    const [input] = all(root, 'textarea');
    input.value = value;
    input.events.input();
  }
  edit('keys.safety', 'Check billing');
  assert.match(text(root), /Trace 42.*Unique IDs/);
  edit('retry_node', 'Limit attempts');
  assert.match(text(root), /Backoff/);
  assert.equal(target(root, 'retry_node').dataset.noted, 'true');
  assert.deepEqual(notes, [
    { target_id: 'keys.safety', text: 'Check billing' },
    { target_id: 'retry_node', text: 'Limit attempts' },
  ]);
  const reordered = structuredClone(artifact);
  reordered.blocks[0].options.reverse();
  reordered.blocks[1].nodes.reverse();
  const next = renderReviewArtifact(reordered, { notes, onNotesChange });
  for (const note of notes) {
    const trigger = target(next, note.target_id);
    assert.equal(trigger.dataset.noted, 'true');
    trigger.events.click();
    assert.equal(all(next, 'textarea')[0].value, note.text);
    all(next, 'section')[0].events.keydown({ key: 'Escape', stopPropagation() {}, preventDefault() {} });
    assert.equal(document.activeElement, trigger);
    assert.equal(all(next, 'textarea').length, 0);
  }
  edit('keys.safety', ' ');
  assert.deepEqual(notes, [{ target_id: 'retry_node', text: 'Limit attempts' }]);
  assert.equal(target(root, 'keys.safety').dataset.noted, 'false');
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

test('Skydive flow deduplicates nodes, preserves literal labels, wraps to 2 lines, and inspects edges', () => {
  const body = [
    'Codex agent -> node_repl + @oai/cua (sky_js) -> one long-lived helper process',
    'helper -stdio JSON-lines (default)-> codex-computer-use.exe (Rust)',
    'helper -SKY_CUA_NATIVE_PIPE=1, 4-byte length-framed JSON-RPC-> \\\\.\\pipe\\codex-skydive-* (Skydive.exe, Swift)',
    'click_element / set_value / secondary action -> UIA patterns (Invoke, Value, Scroll, ExpandCollapse), no coordinates needed',
    'click x,y / scroll / type -> SetCursorPos + SendInput, while an overlay cursor animates separately',
    'get_window_state -> Windows.Graphics.Capture frame pool (already streaming) + cached UIA tree, with diffs',
  ].join('\n');
  const block = sectionToBlock({ kind: 'flow', attrs: { title: 'Action path' }, body });
  const notes = [];
  const root = renderReviewArtifact({ ...artifact, blocks: [block] }, {
    onNotesChange: next => notes.splice(0, notes.length, ...next),
  });
  const svg = all(root, 'svg').find(el => hasClass(el, 'diagram-svg--flow'));
  assert.ok(svg);

  const nodeGroups = all(svg, 'g').filter(el => hasClass(el, 'diagram-node'));
  const edgeGroups = all(svg, 'g').filter(el => hasClass(el, 'diagram-edge'));
  const labels = nodeGroups.map(g => text(all(g, 'title')[0]));
  assert.equal(new Set(labels).size, labels.length, 'one node per unique label');
  assert.equal(labels.filter(l => l.includes('node_repl')).length, 1);
  assert.ok(labels.some(l => l.includes('\\\\.\\pipe\\codex-skydive-*')));

  // Literal text: no markdown/HTML elements inside the SVG.
  for (const forbidden of ['em', 'strong', 'code', 'i', 'b', 'script']) {
    assert.equal(all(svg, forbidden).length, 0, `no <${forbidden}> inside SVG`);
  }
  // Long labels wrap to at most 2 tspan lines and full text shows in the inspector.
  for (const g of nodeGroups) {
    assert.ok(all(g, 'tspan').length <= 2);
  }
  const longNode = nodeGroups.find(g => text(all(g, 'title')[0]).startsWith('Windows.Graphics.Capture'));
  assert.ok(longNode);
  longNode.events.click();
  assert.equal(
    text(all(root, 'section').find(el => hasClass(el, 'review-inspector'))),
    text(all(all(root, 'section')[0], 'strong')[0]) + ' Close Note ',
  );
  assert.equal(
    text(all(all(root, 'section')[0], 'strong')[0]),
    'Windows.Graphics.Capture frame pool (already streaming) + cached UIA tree, with diffs',
  );

  // Clicking an edge opens the inspector with the full literal edge label and saves a note.
  const pipeEdge = edgeGroups.find(g => text(all(g, 'title')[0]).includes('SKY_CUA_NATIVE_PIPE=1'));
  assert.ok(pipeEdge);
  pipeEdge.events.click();
  assert.match(text(all(all(root, 'section')[0], 'strong')[0]), /SKY_CUA_NATIVE_PIPE=1/);
  const [input] = all(root, 'textarea');
  input.value = 'Check framing';
  input.events.input();
  assert.deepEqual(notes, [{ target_id: pipeEdge.dataset.targetId, text: 'Check framing' }]);
  assert.equal(pipeEdge.dataset.noted, 'true');
});

test('sequence renders SVG with interactive participant and message comment targets', () => {
  const block = sectionToBlock({
    kind: 'sequence',
    attrs: { title: 'Write handshake' },
    body: [
      'Client -POST write-> API',
      'API -reserve key-> Key_Store',
      'Key_Store -ok-> API',
    ].join('\n'),
  });
  let notes = [];
  const root = renderReviewArtifact({ ...artifact, blocks: [block] }, { onNotesChange: next => { notes = next; } });
  const svg = all(root, 'svg').find(el => hasClass(el, 'diagram-svg--sequence'));
  assert.ok(svg);
  const participants = all(svg, 'g').filter(el => hasClass(el, 'diagram-participant'));
  const messages = all(svg, 'g').filter(el => hasClass(el, 'diagram-message'));
  assert.equal(participants.length, 3);
  assert.equal(messages.length, 3);
  assert.ok(participants.some(p => text(all(p, 'title')[0]) === 'Key_Store'));

  messages[1].events.click();
  assert.equal(text(all(all(root, 'section')[0], 'strong')[0]), 'reserve key');
  const [input] = all(root, 'textarea');
  input.value = 'Add TTL check';
  input.events.input();
  assert.deepEqual(notes, [{ target_id: messages[1].dataset.targetId, text: 'Add TTL check' }]);
  assert.equal(messages[1].dataset.noted, 'true');
});

test('diagram captions expose one named expand control per flow and sequence', () => {
  const blocks = ['flow', 'sequence'].map(kind =>
    sectionToBlock({ kind, attrs: { title: kind + ' preview' }, body: 'Client -request-> Server' }));
  const root = renderReviewArtifact({ ...artifact, blocks });
  const controls = all(root, 'button').filter(el => hasClass(el, 'diagram-expand'));
  assert.deepEqual(controls.map(b => b['aria-label']), ['Expand flow preview', 'Expand sequence preview']);
  assert.ok(controls.every(b => b['aria-haspopup'] === 'dialog' && typeof b.events.click === 'function'));
  assert.equal(all(root, 'dialog').length, 0);
});

test('renderReviewBlock streams flow and sequence SVGs without interactive comment affordances', () => {
  assert.equal(renderReviewBlock(null), null);
  for (const [kind, body] of [
    ['flow', 'node_repl -> helper -> UIA'],
    ['sequence', 'Client -req-> Server'],
  ]) {
    const block = sectionToBlock({ kind, body });
    const el = renderReviewBlock(block);
    assert.equal(el.tag, 'svg');
    assert.ok(hasClass(el, `diagram-svg--${kind}`));
    assert.equal(all(el, 'g').filter(g => g.role === 'button').length, 0);
    assert.equal(all(el, 'g').filter(g => g['data-commentable'] === 'true').length, 0);
    assert.equal(all(el, 'span').filter(s => hasClass(s, 'diagram-comment-badge')).length, 0);
  }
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
