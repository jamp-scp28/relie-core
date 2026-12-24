import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbPath, findWorkspace, onboardingPath } from '../src/domain/paths.mjs';
import {
  ONBOARDING_VERSION,
  getSetupStatus,
  readOnboarding,
  saveOnboarding,
} from '../src/infra/onboarding.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-onboarding-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeWorkspace(dir, name = 'ws') {
  const ws = join(dir, name);
  mkdirSync(ws, { recursive: true });
  writeFileSync(dbPath(ws), '');
  return ws;
}

describe('onboarding & saved workspace discovery', () => {
  it('recognizes a fresh isolated home with no onboarding state or workspace', () => {
    withTempDir((dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      assert.equal(readOnboarding({ homeDir: home }), null);
      assert.equal(findWorkspace({ env: { USERPROFILE: home }, cwd: neutralCwd }), null);
      assert.equal(findWorkspace({ env: { HOME: home }, cwd: neutralCwd }), null);
      assert.equal(findWorkspace({ env: {}, cwd: neutralCwd }), null);

      const status = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(status.needsSetup, true);
      assert.equal(status.ready, false);
      assert.equal(status.reason, 'fresh');
      assert.equal(status.workspace, null);
      assert.equal(status.dbPath, null);
      assert.equal(status.workspaceValid, false);
      assert.equal(status.source, null);
      assert.equal(status.version, ONBOARDING_VERSION);
      assert.equal(status.completed, false);
      assert.equal(status.completedAt, null);
      assert.equal(status.legacy, false);
      assert.equal(status.legacyWorkspace, null);
      assert.equal(status.stale, false);
      assert.equal(status.staleWorkspace, null);
      assert.equal(status.versionMismatch, false);
      assert.equal(status.onboardingPath, join(home, '.relie-core', 'onboarding.json'));
    });
  });

  it('persists version/completedAt/workspace atomically and restores across restarts', () => {
    withTempDir((dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });
      const ws = makeWorkspace(dir, 'study-ws');

      const saved = saveOnboarding(
        { workspace: ws },
        { homeDir: home, now: () => '2026-12-24T10:00:00.000Z' },
      );

      assert.equal(saved.version, ONBOARDING_VERSION);
      assert.equal(saved.completedAt, '2026-12-24T10:00:00.000Z');
      assert.equal(saved.workspace, ws);

      const stateDir = join(home, '.relie-core');
      const entries = readdirSync(stateDir);
      assert.deepEqual(entries, ['onboarding.json']);

      const raw = JSON.parse(readFileSync(join(stateDir, 'onboarding.json'), 'utf8'));
      assert.equal(raw.version, 1);
      assert.equal(raw.completedAt, '2026-12-24T10:00:00.000Z');
      assert.equal(raw.workspace, ws);

      // Restart with USERPROFILE or HOME isolated to the temp home
      const loaded = readOnboarding({ env: { USERPROFILE: home } });
      assert.deepEqual(loaded, saved);

      const found = findWorkspace({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(found, ws);

      const status = getSetupStatus({ env: { USERPROFILE: home }, cwd: neutralCwd });
      assert.equal(status.needsSetup, false);
      assert.equal(status.ready, true);
      assert.equal(status.reason, 'completed');
      assert.equal(status.workspace, ws);
      assert.equal(status.dbPath, dbPath(ws));
      assert.equal(status.workspaceValid, true);
      assert.equal(status.source, 'onboarding');
      assert.equal(status.completed, true);
      assert.equal(status.completedAt, '2026-12-24T10:00:00.000Z');
      assert.equal(status.savedVersion, 1);
      assert.equal(status.stale, false);
      assert.equal(status.legacy, false);
    });
  });

  it('overwrites existing onboarding atomically and rejects invalid payloads', () => {
    withTempDir((dir) => {
      const home = join(dir, 'home');
      const ws1 = makeWorkspace(dir, 'ws1');
      const ws2 = makeWorkspace(dir, 'ws2');

      saveOnboarding({ workspace: ws1 }, { homeDir: home, now: () => '2026-12-24T10:00:00.000Z' });
      const updated = saveOnboarding(
        { workspace: ws2 },
        { homeDir: home, now: () => '2026-12-24T11:00:00.000Z' },
      );

      assert.equal(updated.workspace, ws2);
      assert.equal(readOnboarding({ homeDir: home }).workspace, ws2);
      assert.deepEqual(readdirSync(join(home, '.relie-core')), ['onboarding.json']);

      assert.throws(() => saveOnboarding({ version: 0, workspace: ws2 }, { homeDir: home }));
      assert.throws(() => saveOnboarding({ completedAt: 123, workspace: ws2 }, { homeDir: home }));
      assert.throws(() => saveOnboarding({ workspace: 123 }, { homeDir: home }));
      assert.throws(() => saveOnboarding({ workspace: ws2 }, { env: {} }));
    });
  });

  it('honors file/env/cli/cwd overrides and manual setup reopen', () => {
    withTempDir((dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      const savedWs = makeWorkspace(dir, 'saved-ws');
      const envWs = makeWorkspace(dir, 'env-ws');
      const cliWs = makeWorkspace(dir, 'cli-ws');
      const cwdWs = makeWorkspace(dir, 'cwd-ws');
      const cwdNested = join(cwdWs, 'sub', 'dir');
      mkdirSync(cwdNested, { recursive: true });

      saveOnboarding({ workspace: savedWs }, { homeDir: home });

      // RELIE_WORKSPACE overrides saved onboarding
      const envStatus = getSetupStatus({
        env: { HOME: home, RELIE_WORKSPACE: envWs },
        cwd: neutralCwd,
      });
      assert.equal(envStatus.needsSetup, false);
      assert.equal(envStatus.ready, true);
      assert.equal(envStatus.reason, 'override');
      assert.equal(envStatus.overridden, true);
      assert.equal(envStatus.source, 'env');
      assert.equal(envStatus.workspace, envWs);

      // --workspace overrides RELIE_WORKSPACE and saved onboarding
      const cliWsStatus = getSetupStatus({
        env: { HOME: home, RELIE_WORKSPACE: envWs },
        cwd: neutralCwd,
        workspace: cliWs,
      });
      assert.equal(cliWsStatus.needsSetup, false);
      assert.equal(cliWsStatus.reason, 'override');
      assert.equal(cliWsStatus.source, 'cli');
      assert.equal(cliWsStatus.workspace, cliWs);

      // --db overrides --workspace
      const cliDbStatus = getSetupStatus({
        env: { HOME: home, RELIE_WORKSPACE: envWs },
        cwd: neutralCwd,
        workspace: cliWs,
        db: dbPath(savedWs),
      });
      assert.equal(cliDbStatus.needsSetup, false);
      assert.equal(cliDbStatus.reason, 'override');
      assert.equal(cliDbStatus.source, 'cli');
      assert.equal(cliDbStatus.workspace, savedWs);
      assert.equal(cliDbStatus.dbPath, dbPath(savedWs));

      // cwd containing relie.db overrides saved onboarding
      const cwdStatus = getSetupStatus({
        env: { HOME: home },
        cwd: cwdNested,
      });
      assert.equal(cwdStatus.needsSetup, false);
      assert.equal(cwdStatus.reason, 'override');
      assert.equal(cwdStatus.source, 'cwd');
      assert.equal(cwdStatus.workspace, cwdWs);

      // Missing override path flags needsSetup
      const missingOverride = getSetupStatus({
        env: { HOME: home, RELIE_WORKSPACE: join(dir, 'does-not-exist') },
        cwd: neutralCwd,
      });
      assert.equal(missingOverride.needsSetup, true);
      assert.equal(missingOverride.ready, false);
      assert.equal(missingOverride.reason, 'missing_override');
      assert.equal(missingOverride.overridden, true);
      assert.equal(missingOverride.stale, true);

      // Manual reopen via flag or RELIE_SETUP=1
      const reopenedFlag = getSetupStatus({
        env: { HOME: home },
        cwd: neutralCwd,
        reopen: true,
      });
      assert.equal(reopenedFlag.needsSetup, true);
      assert.equal(reopenedFlag.ready, false);
      assert.equal(reopenedFlag.reason, 'reopened');
      assert.equal(reopenedFlag.reopened, true);
      assert.equal(reopenedFlag.workspace, savedWs);

      const reopenedEnv = getSetupStatus({
        env: { HOME: home, RELIE_SETUP: '1' },
        cwd: neutralCwd,
      });
      assert.equal(reopenedEnv.needsSetup, true);
      assert.equal(reopenedEnv.reason, 'reopened');
      assert.equal(reopenedEnv.reopened, true);

      // RELIE_ONBOARDING_PATH override
      const customOnboarding = join(dir, 'custom', 'onboard.json');
      assert.equal(
        onboardingPath({ env: { RELIE_ONBOARDING_PATH: customOnboarding } }),
        customOnboarding,
      );
      saveOnboarding({ workspace: cliWs }, { env: { RELIE_ONBOARDING_PATH: customOnboarding } });
      assert.equal(
        findWorkspace({ env: { HOME: home, RELIE_ONBOARDING_PATH: customOnboarding }, cwd: neutralCwd }),
        cliWs,
      );
    });
  });

  it('detects legacy workspaces and prefers completed onboarding over legacy fallback', () => {
    withTempDir((dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      const legacyWs = join(home, 'source', 'relie-workspace');
      mkdirSync(legacyWs, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      // Empty legacy dir without relie.db does not skip first-run setup
      const emptyLegacyStatus = getSetupStatus({ env: { USERPROFILE: home }, cwd: neutralCwd });
      assert.equal(emptyLegacyStatus.needsSetup, true);
      assert.equal(emptyLegacyStatus.ready, false);
      assert.equal(emptyLegacyStatus.reason, 'fresh');
      assert.equal(emptyLegacyStatus.legacy, false);
      assert.equal(emptyLegacyStatus.legacyWorkspace, null);

      // With relie.db present, existing legacy user continues directly without setup
      writeFileSync(dbPath(legacyWs), '');
      const legacyStatus = getSetupStatus({ env: { USERPROFILE: home }, cwd: neutralCwd });
      assert.equal(legacyStatus.needsSetup, false);
      assert.equal(legacyStatus.ready, true);
      assert.equal(legacyStatus.reason, 'legacy');
      assert.equal(legacyStatus.legacy, true);
      assert.equal(legacyStatus.legacyWorkspace, legacyWs);
      assert.equal(legacyStatus.workspace, legacyWs);
      assert.equal(legacyStatus.source, 'legacy');
      assert.equal(legacyStatus.completed, false);
      assert.equal(findWorkspace({ env: { USERPROFILE: home }, cwd: neutralCwd }), legacyWs);

      // Completing onboarding with another workspace takes precedence over legacy
      const chosenWs = makeWorkspace(dir, 'chosen-ws');
      saveOnboarding({ workspace: chosenWs }, { homeDir: home });
      assert.equal(findWorkspace({ env: { USERPROFILE: home }, cwd: neutralCwd }), chosenWs);

      const chosenStatus = getSetupStatus({ env: { USERPROFILE: home }, cwd: neutralCwd });
      assert.equal(chosenStatus.needsSetup, false);
      assert.equal(chosenStatus.reason, 'completed');
      assert.equal(chosenStatus.workspace, chosenWs);
      assert.equal(chosenStatus.source, 'onboarding');
      assert.equal(chosenStatus.legacy, false);
      assert.equal(chosenStatus.legacyWorkspace, legacyWs);
    });
  });

  it('detects stale saved paths, corrupt files, and version mismatches, and recovers cleanly', () => {
    withTempDir((dir) => {
      const home = join(dir, 'home');
      const neutralCwd = join(dir, 'cwd');
      mkdirSync(home, { recursive: true });
      mkdirSync(neutralCwd, { recursive: true });

      // 1. Deleted workspace directory -> stale
      const ephemeralWs = makeWorkspace(dir, 'ephemeral');
      saveOnboarding({ workspace: ephemeralWs }, { homeDir: home });
      rmSync(ephemeralWs, { recursive: true, force: true });

      assert.equal(findWorkspace({ env: { HOME: home }, cwd: neutralCwd }), null);
      const staleDirStatus = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(staleDirStatus.needsSetup, true);
      assert.equal(staleDirStatus.ready, false);
      assert.equal(staleDirStatus.reason, 'stale_workspace');
      assert.equal(staleDirStatus.stale, true);
      assert.equal(staleDirStatus.staleWorkspace, ephemeralWs);
      assert.equal(staleDirStatus.workspace, null);

      // 2. Existing directory with missing relie.db -> stale
      const noDbWs = makeWorkspace(dir, 'no-db');
      saveOnboarding({ workspace: noDbWs }, { homeDir: home });
      rmSync(dbPath(noDbWs));

      assert.equal(findWorkspace({ env: { HOME: home }, cwd: neutralCwd }), null);
      const staleDbStatus = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(staleDbStatus.needsSetup, true);
      assert.equal(staleDbStatus.reason, 'stale_workspace');
      assert.equal(staleDbStatus.stale, true);
      assert.equal(staleDbStatus.staleWorkspace, noDbWs);

      // 3. Stale saved path with legacy workspace available for recovery
      const legacyWs = join(home, 'source', 'relie-workspace');
      mkdirSync(legacyWs, { recursive: true });
      writeFileSync(dbPath(legacyWs), '');

      const staleWithLegacy = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(staleWithLegacy.needsSetup, true);
      assert.equal(staleWithLegacy.reason, 'stale_workspace');
      assert.equal(staleWithLegacy.stale, true);
      assert.equal(staleWithLegacy.legacy, true);
      assert.equal(staleWithLegacy.legacyWorkspace, legacyWs);
      // findWorkspace skips stale saved path and falls back to legacy
      assert.equal(findWorkspace({ env: { HOME: home }, cwd: neutralCwd }), legacyWs);

      // Recovery by saving a valid workspace
      const recoveredWs = makeWorkspace(dir, 'recovered');
      saveOnboarding({ workspace: recoveredWs }, { homeDir: home });
      const recoveredStatus = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(recoveredStatus.needsSetup, false);
      assert.equal(recoveredStatus.ready, true);
      assert.equal(recoveredStatus.reason, 'completed');
      assert.equal(recoveredStatus.stale, false);
      assert.equal(recoveredStatus.workspace, recoveredWs);

      // 4. Unversioned / mismatched version in onboarding.json
      const file = onboardingPath({ homeDir: home });
      assert.ok(existsSync(file));
      writeFileSync(file, JSON.stringify({ completedAt: '2025-01-01T00:00:00.000Z', workspace: recoveredWs }));
      const unversionedStatus = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(unversionedStatus.needsSetup, true);
      assert.equal(unversionedStatus.versionMismatch, true);
      assert.equal(unversionedStatus.completed, false);
      assert.equal(unversionedStatus.reason, 'version_mismatch');
      assert.equal(unversionedStatus.workspace, recoveredWs);

      // 5. Corrupt JSON -> safe null read without crashing
      writeFileSync(file, '{not-valid-json');
      assert.equal(readOnboarding({ homeDir: home }), null);
      const corruptStatus = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(corruptStatus.needsSetup, false);
      assert.equal(corruptStatus.reason, 'legacy');
      assert.equal(corruptStatus.workspace, legacyWs);

      // 6. Interrupted setup (completedAt: null) on default legacy path does NOT skip onboarding
      saveOnboarding({ workspace: legacyWs, completedAt: null }, { homeDir: home });
      const interruptedStatus = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(interruptedStatus.needsSetup, true);
      assert.equal(interruptedStatus.ready, false);
      assert.equal(interruptedStatus.reason, 'interrupted');
      assert.equal(interruptedStatus.workspace, legacyWs);
      assert.equal(interruptedStatus.workspaceValid, true);
      assert.equal(interruptedStatus.completed, false);
      assert.equal(findWorkspace({ env: { HOME: home }, cwd: neutralCwd }), legacyWs);

      // 7. onboardingVersion alias is accepted when reading hand-authored files
      writeFileSync(
        file,
        JSON.stringify({ onboardingVersion: 1, completedAt: '2026-12-24T12:00:00Z', workspace: recoveredWs }),
      );
      const aliasStatus = getSetupStatus({ env: { HOME: home }, cwd: neutralCwd });
      assert.equal(aliasStatus.needsSetup, false);
      assert.equal(aliasStatus.reason, 'completed');
      assert.equal(aliasStatus.workspace, recoveredWs);
    });
  });
});
