import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ensureLogoSprite, logoRef, makeKit, readPalette } from '../web/public/components/study/svg.mjs';

const fakeDoc = () => {
  const nodes = [];
  return {
    nodes,
    body: { appendChild: (n) => nodes.push(n) },
    getElementById: (id) => nodes.find((n) => n.id === id) ?? null,
    createElement: () => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }),
  };
};

describe('web/public/components/study/svg.mjs logo sprite', () => {
  it('keeps the external logo until the page has its own copy, then references it locally', async () => {
    const kit = makeKit(readPalette());
    assert.match(kit.core(0, 0), /href="\.\/icons\/logo\.svg#relie-ribbon"/);
    assert.equal(await ensureLogoSprite(fakeDoc(), async () => ({ ok: false })), false);
    assert.equal(logoRef(), './icons/logo.svg');

    const doc = fakeDoc();
    const svg = readFileSync(new URL('../web/public/icons/logo.svg', import.meta.url), 'utf8');
    let calls = 0;
    const fetchFn = async () => { calls += 1; return { ok: true, text: async () => svg }; };
    const [a, b] = await Promise.all([ensureLogoSprite(doc, fetchFn), ensureLogoSprite(doc, fetchFn)]);
    assert.equal(a && b, true);
    assert.equal(calls, 1);
    assert.equal(doc.nodes.length, 1);
    const sprite = doc.nodes[0];
    assert.equal(sprite.id, 'relie-logo-sprite');
    assert.match(sprite.innerHTML, /id="relie-ribbon"/);
    assert.doesNotMatch(sprite.innerHTML, /<style|class="ribbon"/);
    assert.notEqual(sprite.attrs.style.includes('display:none'), true);
    assert.match(kit.core(0, 0), /<use href="#relie-ribbon"\/>.*<use href="#relie-prompt"\/>/);
    assert.equal(await ensureLogoSprite(doc, fetchFn), true);
    assert.equal(calls, 1);
  });
});
