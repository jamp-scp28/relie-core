import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSettingsItems,
  getConfigurableSettings,
  normalizeReviewCardMode,
  readReviewCardMode,
  REVIEW_CARD_MODES,
} from '../src/infra/settings.mjs';
import { parseArgs } from '../src/api/cli/config-args.mjs';
import { executeCommand } from '../src/api/cli/config-commands.mjs';
import { formatResult } from '../src/api/cli/format.mjs';
import { saveItem } from '../src/app/config-actions.mjs';
import {
  buildTurnNote,
  CHAT_REVIEW_ALWAYS_RULE,
  CHAT_REVIEW_RULE,
  resolveChatReviewMode,
} from '../src/app/turn-note.mjs';
import { buildCoordinatorPrompt } from '../src/domain/coordinator.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

const withWorkspace = (fn) => {
  const ws = mkdtempSync(join(tmpdir(), 'relie-review-cards-'));
  try {
    return fn(ws);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
};

describe('reviewCards setting', () => {
  it('defaults to auto, normalizes aliases and ignores invalid stored values', () => {
    assert.deepEqual(REVIEW_CARD_MODES, ['always', 'auto', 'off']);
    assert.equal(normalizeReviewCardMode('ALL'), 'always');
    assert.equal(normalizeReviewCardMode('on'), 'always');
    assert.equal(normalizeReviewCardMode('partial'), 'auto');
    assert.equal(normalizeReviewCardMode('Off'), 'off');
    assert.equal(normalizeReviewCardMode('sometimes'), null);
    withWorkspace((ws) => {
      assert.equal(readReviewCardMode(ws), 'auto');
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ reviewCards: 'bogus' }));
      assert.equal(readReviewCardMode(ws), 'auto');
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ reviewCards: 'off' }));
      assert.equal(readReviewCardMode(ws), 'off');
      assert.equal(readReviewCardMode(null), 'auto');
    });
  });

  it('is editable from the CLI and the web config, and shown in settings output', () => {
    withWorkspace((ws) => {
      const res = executeCommand(parseArgs(['settings', 'set', '--review-cards', 'always']), { cwd: ws });
      assert.equal(res.data.reviewCards, 'always');
      assert.match(formatResult(res), /reviewCards: always/);
      assert.throws(
        () => executeCommand(parseArgs(['settings', 'set', '--review-cards', 'maybe']), { cwd: ws }),
        /Invalid reviewCards "maybe". Expected one of: always, auto, off/,
      );

      const item = buildSettingsItems(ws).find((i) => i.key === 'reviewCards');
      assert.equal(item.kind, 'enum');
      assert.deepEqual(item.options, ['always', 'auto', 'off']);
      assert.match(item.hint, /every chat reply/);
      saveItem({ workspace: ws }, 'settings', item, { value: 'off' });
      assert.equal(getConfigurableSettings(ws).reviewCards, 'off');
      assert.match(buildSettingsItems(ws).find((i) => i.key === 'reviewCards').hint, /never asked/);
    });
  });

  it('turn note: always → required rule, auto → optional rule, off → no review rule', () => {
    const note = (reviewCards) => buildTurnNote({ prompt: 'hi', includeChatReview: true, reviewCards });
    assert.ok(note('always').includes(CHAT_REVIEW_ALWAYS_RULE));
    assert.ok(!note('always').includes(CHAT_REVIEW_RULE));
    assert.ok(note('auto').includes(CHAT_REVIEW_RULE));
    assert.doesNotMatch(note('off'), /<review>|interactive review/i);
    // Legacy callers without the setting keep the boolean behavior.
    assert.equal(resolveChatReviewMode(null, true), 'auto');
    assert.equal(resolveChatReviewMode(null, false), 'off');
    // Loop turns never get the chat rule (the coordinator has its own).
    assert.doesNotMatch(
      buildTurnNote({ prompt: 'hi', reviewCards: 'always', loop: { currentStep: 0 } }),
      /Interactive review \(required/,
    );
  });

  it('coordinator prompt follows the setting', () => {
    assert.match(buildCoordinatorPrompt({ reviewCards: 'always' }), /Always append exactly one compact v1 review/);
    assert.match(buildCoordinatorPrompt({ reviewCards: 'auto' }), /Optionally append a compact v1 review/);
    assert.match(buildCoordinatorPrompt(), /Optionally append a compact v1 review/);
    assert.doesNotMatch(buildCoordinatorPrompt({ reviewCards: 'off' }), /<review>|v1 review/);
  });

  it('standalone api reads the setting per turn for human sessions only', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-review-cards-api-'));
    const db = createFixture();
    try {
      const calls = [];
      const runner = {
        sent: [],
        sessionIds: () => [],
        stop: () => true,
        getQueue: () => [],
        removeQueueItem: () => [],
        send: async (sid, prompt, opts) => { runner.sent.push({ sid, prompt, opts }); return { status: 'idle' }; },
      };
      const api = createStandaloneApi({
        db,
        workspace: ws,
        runner,
        buildTurnNoteImpl: (opts) => { calls.push(opts); return ''; },
      });

      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ reviewCards: 'always' }));
      const { id } = await api.createSession({ prompt: 'first' });
      assert.equal(calls.at(-1).reviewCards, 'always');

      // Toggle without restarting: the next turn picks it up.
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ reviewCards: 'off' }));
      await api.sendMessage(id, 'second');
      assert.equal(calls.at(-1).reviewCards, 'off');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
