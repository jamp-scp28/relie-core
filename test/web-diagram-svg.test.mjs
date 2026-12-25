import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutFlow,
  layoutSequence,
  renderDiagramSvg,
  wrapLabel,
} from '../web/public/lib/diagram-svg.mjs';
import { parseFlow, sectionToBlock } from '../web/public/lib/reply-sections.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Exact Skydive "Action path" <flow> from the session transcript (relie.db turn 6864).
const SKYDIVE_ACTION_PATH = [
  'Codex agent -> node_repl + @oai/cua (sky_js) -> one long-lived helper process',
  'helper -stdio JSON-lines (default)-> codex-computer-use.exe (Rust)',
  'helper -SKY_CUA_NATIVE_PIPE=1, 4-byte length-framed JSON-RPC-> \\\\.\\pipe\\codex-skydive-* (Skydive.exe, Swift)',
  'click_element / set_value / secondary action -> UIA patterns (Invoke, Value, Scroll, ExpandCollapse), no coordinates needed',
  'click x,y / scroll / type -> SetCursorPos + SendInput, while an overlay cursor animates separately',
  'get_window_state -> Windows.Graphics.Capture frame pool (already streaming) + cached UIA tree, with diffs',
].join('\n');

function createMockDoc({ withNS = true } = {}) {
  const nsCalls = [];
  function makeNode(tag, ns = null) {
    return {
      nodeType: 1,
      tagName: tag,
      namespaceURI: ns,
      attributes: {},
      dataset: {},
      children: [],
      events: {},
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      getAttribute(name) {
        return name in this.attributes ? this.attributes[name] : null;
      },
      addEventListener(name, handler) {
        this.events[name] = handler;
      },
      appendChild(child) {
        this.children.push(child);
      },
    };
  }
  const doc = {
    nsCalls,
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text) };
    },
    createElement(tag) {
      return makeNode(tag, null);
    },
  };
  if (withNS) {
    doc.createElementNS = (ns, tag) => {
      nsCalls.push([ns, tag]);
      return makeNode(tag, ns);
    };
  }
  return doc;
}

const findAll = (root, pred) => {
  const out = [];
  const walk = (n) => {
    if (!n || n.nodeType !== 1) return;
    if (pred(n)) out.push(n);
    for (const c of n.children ?? []) walk(c);
  };
  walk(root);
  return out;
};

const textOf = (node) => {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent;
  return (node.children ?? []).map(textOf).join('');
};

const hasClass = (el, cls) => String(el.getAttribute('class') ?? '').split(/\s+/).includes(cls);

function assertNoOverlaps(boxes, label = 'box') {
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const overlaps = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
      assert.equal(overlaps, false, `${label} overlap between "${a.label}" and "${b.label}"`);
    }
  }
}

describe('diagram-svg: wrapLabel', () => {
  it('wraps long labels to at most 2 plain-text lines with ellipsis and keeps underscores literal', () => {
    assert.deepEqual(wrapLabel('node_repl + @oai/cua (sky_js)', 30, 2), ['node_repl + @oai/cua (sky_js)']);

    const long = 'Windows.Graphics.Capture frame pool (already streaming) + cached UIA tree, with diffs';
    const wrapped = wrapLabel(long, 26, 2);
    assert.equal(wrapped.length, 2);
    assert.ok(wrapped[0].length <= 26, wrapped[0]);
    assert.ok(wrapped[1].length <= 26, wrapped[1]);
    assert.ok(wrapped[1].endsWith('…'), wrapped[1]);

    const snake = wrapLabel('click_element / set_value / secondary action', 26, 2);
    assert.equal(snake.length, 2);
    assert.equal(snake.join(' '), 'click_element / set_value / secondary action');

    // Unbroken token longer than 2 lines still caps at 2 lines with ellipsis.
    const unbroken = 'a'.repeat(80);
    const hard = wrapLabel(unbroken, 20, 2);
    assert.equal(hard.length, 2);
    assert.ok(hard[0].length <= 20);
    assert.ok(hard[1].length <= 20 && hard[1].endsWith('…'));
  });
});

describe('diagram-svg: layoutFlow', () => {
  it('lays out the Skydive "Action path" flow left-to-right with zero overlaps and no duplicate nodes', () => {
    const parsed = parseFlow(SKYDIVE_ACTION_PATH);
    const block = sectionToBlock(
      { kind: 'flow', attrs: { title: 'Action path (from the shipped JS and binaries)' }, body: SKYDIVE_ACTION_PATH },
      0,
    );
    assert.equal(parsed.nodes.length, 12);
    const layout = layoutFlow(block.nodes, block.edges, { idPrefix: block.target_id });

    assert.equal(layout.nodes.length, 12);
    assert.equal(new Set(layout.nodes.map((n) => n.label)).size, 12, 'no duplicate labels');
    assert.equal(new Set(layout.nodes.map((n) => n.target_id)).size, 12, 'no duplicate target_ids');
    assert.equal(layout.edges.length, 7);
    assert.equal(layout.layers, 3);
    assertNoOverlaps(layout.nodes, 'Skydive node');

    const byId = new Map(layout.nodes.map((n) => [n.id, n]));
    for (const edge of layout.edges) {
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      assert.ok(to.layer > from.layer, `expected ${from.label} -> ${to.label} to advance left-to-right`);
      assert.ok(to.x > from.x + from.width, `expected gap between ${from.label} and ${to.label}`);
    }
    for (const node of layout.nodes) {
      assert.ok(node.x >= 0 && node.y >= 0);
      assert.ok(node.x + node.width <= layout.width, `${node.label} clipped on right`);
      assert.ok(node.y + node.height <= layout.height, `${node.label} clipped on bottom`);
      assert.ok(node.lines.length >= 1 && node.lines.length <= 2);
    }
  });

  it('deduplicates nodes sharing the same label and remaps incident edges', () => {
    const layout = layoutFlow(
      [
        { target_id: 'n1', label: 'Helper' },
        { target_id: 'n2', label: 'Helper' },
        { target_id: 'n3', label: 'Backend' },
      ],
      [
        { from: 'n2', to: 'n3', label: 'rpc' },
        { from: 'n1', to: 'n3', label: 'rpc' },
      ],
      { idPrefix: 'dedupe' },
    );
    assert.equal(layout.nodes.length, 2);
    assert.equal(layout.dedupedCount, 1);
    assert.equal(layout.edges.length, 1);
    assert.equal(layout.edges[0].from, 'n1');
    assert.equal(layout.edges[0].to, 'n3');
    assert.equal(layout.edges[0].target_id, 'dedupe_e1');
  });

  it('handles cycles, self-loops, skip-edges, and empty input without overlapping or looping forever', () => {
    const empty = layoutFlow([], []);
    assert.deepEqual(empty.nodes, []);
    assert.deepEqual(empty.edges, []);

    const cyclic = layoutFlow(
      [
        { target_id: 'a', label: 'Start' },
        { target_id: 'b', label: 'Check' },
        { target_id: 'c', label: 'Done' },
      ],
      [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'c', to: 'a', label: 'retry' },
        { from: 'b', to: 'b', label: 'poll' },
        { from: 'a', to: 'c', label: 'cached' },
      ],
    );
    assert.equal(cyclic.nodes.length, 3);
    assert.equal(cyclic.edges.length, 5);
    assertNoOverlaps(cyclic.nodes, 'cyclic node');
    assert.equal(cyclic.edges.find((e) => e.label === 'retry').kind, 'back');
    assert.equal(cyclic.edges.find((e) => e.label === 'poll').kind, 'self');
    assert.ok(cyclic.edges.find((e) => e.label === 'cached').path.includes('S '), 'skip-edge routes around middle layer');
  });
});

describe('diagram-svg: layoutSequence', () => {
  it('spaces lifelines horizontally and orders right, left, and self messages vertically', () => {
    const layout = layoutSequence(
      [
        { target_id: 'p1', label: 'Client' },
        { target_id: 'p2', label: 'API' },
        { target_id: 'p3', label: 'DB' },
      ],
      [
        { target_id: 'm1', from: 'p1', to: 'p2', label: 'POST /write' },
        { target_id: 'm2', from: 'p2', to: 'p2', label: 'validate key_id' },
        { target_id: 'm3', from: 'p2', to: 'p3', label: 'INSERT row' },
        { target_id: 'm4', from: 'p3', to: 'p1', label: '200 OK' },
      ],
    );
    assert.equal(layout.participants.length, 3);
    assertNoOverlaps(layout.participants, 'participant');
    assert.ok(layout.participants[0].cx < layout.participants[1].cx);
    assert.ok(layout.participants[1].cx < layout.participants[2].cx);

    assert.equal(layout.messages.length, 4);
    assert.equal(layout.messages[0].direction, 'right');
    assert.equal(layout.messages[1].direction, 'self');
    assert.equal(layout.messages[2].direction, 'right');
    assert.equal(layout.messages[3].direction, 'left');
    for (let i = 1; i < layout.messages.length; i++) {
      assert.ok(layout.messages[i].y > layout.messages[i - 1].y, 'messages advance downward');
    }
    for (const p of layout.participants) {
      assert.ok(p.x + p.width <= layout.width);
      assert.ok(p.lifelineY2 <= layout.height);
    }
  });

  it('auto-adds participants referenced only by messages and deduplicates duplicates', () => {
    const layout = layoutSequence(
      [{ target_id: 'p1', label: 'Agent' }, { target_id: 'p2', label: 'Agent' }],
      [{ from: 'Agent', to: 'node_repl', label: 'eval' }],
    );
    assert.equal(layout.participants.length, 2);
    assert.equal(layout.participants[0].label, 'Agent');
    assert.equal(layout.participants[1].label, 'node_repl');
    assert.equal(layout.messages[0].from, 'p1');
    assert.equal(layout.messages[0].to, layout.participants[1].id);
  });
});

describe('diagram-svg: renderDiagramSvg', () => {
  it('renders Skydive flow SVG with SVG namespace, data-target-id, literal plain-text labels, <=2 lines, and full <title>', () => {
    const block = sectionToBlock(
      { kind: 'flow', attrs: { title: 'Action path' }, body: SKYDIVE_ACTION_PATH },
      0,
    );
    const doc = createMockDoc({ withNS: true });
    const inspected = [];
    const svg = renderDiagramSvg(block, {
      doc,
      inspect: (target) => inspected.push(target),
    });

    assert.equal(svg.tagName, 'svg');
    assert.equal(svg.namespaceURI, SVG_NS);
    assert.equal(svg.getAttribute('data-target-id'), block.target_id);
    assert.equal(hasClass(svg, 'diagram-svg--flow'), true);
    assert.ok(doc.nsCalls.some(([ns, tag]) => ns === SVG_NS && tag === 'text'));
    assert.ok(doc.nsCalls.some(([ns, tag]) => ns === SVG_NS && tag === 'title'));

    const nodeGroups = findAll(svg, (el) => hasClass(el, 'diagram-node'));
    const edgeGroups = findAll(svg, (el) => hasClass(el, 'diagram-edge'));
    assert.equal(nodeGroups.length, 12);
    assert.equal(edgeGroups.length, 7);

    // Every node and edge has data-target-id (attribute + dataset) and a <title> with full text.
    const seenIds = new Set();
    for (const g of [...nodeGroups, ...edgeGroups]) {
      const id = g.getAttribute('data-target-id');
      assert.ok(id, 'missing data-target-id');
      assert.equal(g.dataset.targetId, id);
      assert.equal(seenIds.has(id), false, `duplicate target id ${id}`);
      seenIds.add(id);

      const titles = findAll(g, (el) => el.tagName === 'title');
      assert.equal(titles.length, 1, `expected <title> on ${id}`);
      assert.ok(textOf(titles[0]).length > 0);

      const tspans = findAll(g, (el) => el.tagName === 'tspan');
      assert.ok(tspans.length <= 2, `expected <= 2 wrapped lines on ${id}, got ${tspans.length}`);
    }

    // Literal plain text preserved (no markdown italics/code, no stripped underscores/asterisks).
    const allText = textOf(svg);
    assert.ok(allText.includes('node_repl'), 'node_repl stays literal');
    assert.ok(allText.includes('SKY_CUA_NATIVE_PIPE=1'), 'edge label underscores stay literal');
    assert.ok(allText.includes('codex-skydive-*'), 'asterisks stay literal');
    assert.equal(findAll(svg, (el) => ['em', 'strong', 'code', 'i', 'b'].includes(el.tagName)).length, 0);

    // Long label is truncated in visible <tspan>s but preserved verbatim in <title>.
    const longText = 'Windows.Graphics.Capture frame pool (already streaming) + cached UIA tree, with diffs';
    const longGroup = nodeGroups.find((g) => textOf(findAll(g, (el) => el.tagName === 'title')[0]) === longText);
    assert.ok(longGroup, 'long node title must keep full text');
    const longLines = findAll(longGroup, (el) => el.tagName === 'tspan').map(textOf);
    assert.equal(longLines.length, 2);
    assert.ok(longLines[1].endsWith('…'));

    // Click and keyboard activation invoke inspect with target_id and full label.
    longGroup.events.click({ stopPropagation() {} });
    edgeGroups[2].events.keydown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    assert.equal(inspected.length, 2);
    assert.equal(inspected[0].target_id, longGroup.getAttribute('data-target-id'));
    assert.equal(inspected[0].label, longText);
    assert.equal(inspected[1].target_id, edgeGroups[2].getAttribute('data-target-id'));
    assert.equal(inspected[1].label, 'stdio JSON-lines (default)');
  });

  it('escapes markdown/HTML-looking text as plain text and supports mock DOMs without createElementNS', () => {
    const doc = createMockDoc({ withNS: false });
    const svg = renderDiagramSvg({
      kind: 'flow',
      target_id: 'sec',
      nodes: [
        { target_id: 'n1', label: '**bold** _italic_ `code`' },
        { target_id: 'n2', label: '<script>alert(1)</script>' },
      ],
      edges: [{ from: 'n1', to: 'n2', label: 'a_b_c' }],
    }, { doc });
    assert.equal(findAll(svg, (el) => el.tagName === 'script').length, 0);
    assert.ok(textOf(svg).includes('**bold** _italic_ `code`'));
    assert.ok(textOf(svg).includes('<script>alert(1)</script>'));
    assert.ok(textOf(svg).includes('a_b_c'));
  });

  it('renders sequence SVG with data-target-id on every participant and message', () => {
    const doc = createMockDoc({ withNS: true });
    const inspected = [];
    const svg = renderDiagramSvg({
      kind: 'sequence',
      target_id: 'seq_1',
      title: 'Helper IPC',
      participants: [
        { target_id: 'seq_1_p1', label: 'node_repl' },
        { target_id: 'seq_1_p2', label: 'codex-computer-use.exe' },
      ],
      messages: [
        { target_id: 'seq_1_m1', from: 'seq_1_p1', to: 'seq_1_p2', label: 'click_element(index=3) via stdio JSON-lines protocol' },
        { target_id: 'seq_1_m2', from: 'seq_1_p2', to: 'seq_1_p1', label: 'ok' },
      ],
    }, { doc, inspect: (t) => inspected.push(t) });

    assert.equal(hasClass(svg, 'diagram-svg--sequence'), true);
    const participants = findAll(svg, (el) => hasClass(el, 'diagram-participant'));
    const messages = findAll(svg, (el) => hasClass(el, 'diagram-message'));
    assert.equal(participants.length, 2);
    assert.equal(messages.length, 2);

    assert.deepEqual(participants.map((p) => p.getAttribute('data-target-id')), ['seq_1_p1', 'seq_1_p2']);
    assert.deepEqual(messages.map((m) => m.getAttribute('data-target-id')), ['seq_1_m1', 'seq_1_m2']);

    const fullMsg = 'click_element(index=3) via stdio JSON-lines protocol';
    assert.equal(textOf(findAll(messages[0], (el) => el.tagName === 'title')[0]), fullMsg);
    assert.ok(findAll(messages[0], (el) => el.tagName === 'tspan').length <= 2);

    messages[0].events.click({ stopPropagation() {} });
    assert.equal(inspected[0].target_id, 'seq_1_m1');
    assert.equal(inspected[0].label, fullMsg);
  });

  it('rejects unsupported diagram block kinds', () => {
    const doc = createMockDoc();
    assert.throws(() => renderDiagramSvg({ kind: 'bullets', items: ['a'] }, { doc }), TypeError);
    assert.throws(() => renderDiagramSvg(null, { doc }), TypeError);
  });
});
