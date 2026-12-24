import assert from 'node:assert/strict';

/**
 * Asserts a DOM-shim lookup found nothing.
 *
 * Never write `assert.equal(root.querySelector(sel), null)`: when it fails, `assert` builds its diff
 * by inspecting the node at depth 1000, and a shim node links to its document and window. That cyclic
 * graph expands until the process holds many GB (a 76 GB commit took the whole machine down once).
 * `assert.ok` with a message never inspects its value.
 */
export function assertNoNode(node, message = 'expected no matching element') {
  assert.ok(node == null, message);
}
