import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanChildEnv } from '../src/app/windows.mjs';

describe('cleanChildEnv', () => {
  it('removes nested agent markers', () => {
    const env = { PATH: 'C:\\bin', CLAUDECODE: '1', claude_code_entrypoint: 'cli' };
    assert.deepEqual(cleanChildEnv(env), { PATH: env.PATH });
  });
});
