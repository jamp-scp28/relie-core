import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readDeskApprovedApps,
  writeDeskApprovedApps,
} from '../src/infra/settings.mjs';
import {
  SETTINGS_DESK_APPS_SECTION,
  buildDeskAppsList,
  removeDeskApp,
  sectionRowSummary,
} from '../web/public/lib/config-sections.mjs';

describe('deskApprovedApps settings', () => {
  it('returns an empty list without writing settings.json when missing or invalid', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-desk-settings-'));
    try {
      assert.deepEqual(readDeskApprovedApps(null), []);
      assert.deepEqual(readDeskApprovedApps(ws), []);
      assert.equal(existsSync(join(ws, 'settings.json')), false);

      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ deskApprovedApps: 'not-an-array' }));
      assert.deepEqual(readDeskApprovedApps(ws), []);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('persists deduped deskApprovedApps entries while preserving unrelated settings', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-desk-settings-'));
    try {
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ permissionMode: 'auto', workMin: 40 }));

      assert.throws(() => writeDeskApprovedApps('', []), /Workspace path is required/);
      assert.throws(() => writeDeskApprovedApps(ws, 'bad'), TypeError);

      const saved = writeDeskApprovedApps(ws, [
        { app: ' Notepad.exe ', displayName: 'Notepad', addedAt: '2026-12-24T12:00:00.000Z' },
        { app: 'notepad.exe', displayName: 'Duplicate Notepad', addedAt: '2026-12-25T12:00:00.000Z' },
        { app: 'code.exe' },
        { app: '   ' },
        null,
        ['array-ignored'],
      ]);

      assert.equal(saved.length, 2);
      assert.deepEqual(saved[0], {
        app: 'Notepad.exe',
        displayName: 'Notepad',
        addedAt: '2026-12-24T12:00:00.000Z',
      });
      assert.equal(saved[1].app, 'code.exe');
      assert.equal(saved[1].displayName, 'code.exe');
      assert.match(saved[1].addedAt, /^\d{4}-\d{2}-\d{2}T/);

      const raw = JSON.parse(readFileSync(join(ws, 'settings.json'), 'utf8'));
      assert.equal(raw.permissionMode, 'auto');
      assert.equal(raw.workMin, 40);
      assert.deepEqual(raw.deskApprovedApps, saved);
      assert.deepEqual(readDeskApprovedApps(ws), saved);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('exposes a frozen Desk apps section descriptor that never auto-adds apps', () => {
    assert.ok(Object.isFrozen(SETTINGS_DESK_APPS_SECTION));
    assert.equal(SETTINGS_DESK_APPS_SECTION.id, 'desk-apps');
    assert.equal(SETTINGS_DESK_APPS_SECTION.settingKey, 'deskApprovedApps');
    assert.equal(SETTINGS_DESK_APPS_SECTION.label, 'Desk apps');
    assert.equal(SETTINGS_DESK_APPS_SECTION.removeLabel, 'Remove');
    assert.equal(SETTINGS_DESK_APPS_SECTION.canAdd, false);
    assert.equal(SETTINGS_DESK_APPS_SECTION.canRemove, true);
    assert.equal(SETTINGS_DESK_APPS_SECTION.requiresUserClick, true);
  });

  it('lists approved desk apps as always with a Remove action and removes without mutation', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-desk-settings-'));
    try {
      const initial = writeDeskApprovedApps(ws, [
        { app: 'calc.exe', displayName: 'Calculator', addedAt: '2026-12-24T10:00:00.000Z' },
        { app: 'code.exe', displayName: 'VS Code', addedAt: '2026-12-24T11:00:00.000Z' },
      ]);

      const rows = buildDeskAppsList([
        ...initial,
        { app: 'CALC.EXE', displayName: 'Duplicate Calc', addedAt: '2026-12-24T12:00:00.000Z' },
      ]);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].title, 'Calculator');
      assert.equal(rows[0].subtitle, 'calc.exe');
      assert.deepEqual(rows[0].badges, ['always']);
      assert.deepEqual(rows[0].actions, [{ id: 'remove-desk-app', label: 'Remove', app: 'calc.exe' }]);
      assert.deepEqual(buildDeskAppsList(null), []);

      const emptySummary = sectionRowSummary('settings', {
        key: 'deskApprovedApps',
        label: 'Desk apps',
        kind: 'deskApps',
        value: [],
      });
      assert.equal(emptySummary.meta, 'none');

      const summary = sectionRowSummary('settings', {
        key: 'deskApprovedApps',
        label: 'Desk apps',
        kind: 'deskApps',
        value: initial,
      });
      assert.equal(summary.title, 'Desk apps');
      assert.equal(summary.meta, '2 apps');

      const afterRemove = removeDeskApp(initial, 'CALC.EXE');
      assert.equal(initial.length, 2);
      assert.equal(afterRemove.length, 1);
      assert.equal(afterRemove[0].app, 'code.exe');

      writeDeskApprovedApps(ws, afterRemove);
      assert.deepEqual(readDeskApprovedApps(ws), afterRemove);

      writeDeskApprovedApps(ws, removeDeskApp(afterRemove, 'code.exe'));
      assert.deepEqual(readDeskApprovedApps(ws), []);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
