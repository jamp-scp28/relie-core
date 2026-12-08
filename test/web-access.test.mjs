import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_WEB_PORT,
  readWebAccess,
  resolveWebConfig,
  writeWebAccess,
} from '../web/server/access.mjs';

describe('web/server/access.mjs', () => {
  it('reuses persisted port and token across restarts and rotates token only on newToken', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'relie-web-access-'));
    try {
      const first = resolveWebConfig({ workspace, env: {} });
      assert.equal(first.port, DEFAULT_WEB_PORT);
      assert.equal(first.isExplicitPort, false);
      assert.equal(first.shouldPersistToken, true);
      assert.ok(first.token.length >= 32);

      writeWebAccess(workspace, { port: first.port, token: first.token });
      const saved = readWebAccess(workspace);
      assert.deepEqual(saved, { port: DEFAULT_WEB_PORT, token: first.token });

      const second = resolveWebConfig({ workspace, env: {} });
      assert.equal(second.port, DEFAULT_WEB_PORT);
      assert.equal(second.token, first.token);
      assert.equal(second.hasSavedPort, true);

      const rotated = resolveWebConfig({ workspace, newToken: true, env: {} });
      assert.equal(rotated.port, DEFAULT_WEB_PORT);
      assert.notEqual(rotated.token, first.token);

      const overridden = resolveWebConfig({
        workspace,
        explicitPort: 0,
        explicitToken: 'custom-tok-123456',
        env: {},
      });
      assert.equal(overridden.port, 0);
      assert.equal(overridden.isExplicitPort, true);
      assert.equal(overridden.token, 'custom-tok-123456');
      assert.equal(overridden.shouldPersistToken, false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
