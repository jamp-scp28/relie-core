import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { desktopVerification } from '../web/server/island-verification.mjs';
import { brainTools } from '../web/server/voice-brain.mjs';

const WIN = 7;
const state = (selected) => ({
  window: { id: WIN, app: 'C:\\Program Files\\WindowsApps\\AppleMusic.exe', title: 'Apple Music' },
  accessibility: {
    tree: `[0] List "Songs"\n[1] ListItem "First song"${selected ? ' selected' : ''}\n[2] Button "Play"`,
    controls: [
      { name: 'Songs', role: 'List', enabled: true },
      { name: 'First song', role: 'ListItem', enabled: true, state: selected ? 'selected' : '' },
      { name: 'Play', role: 'Button', enabled: true },
    ],
    focused_element: null,
  },
});
const click = (elementIndex, clickCount) => ({ windowId: WIN, elementIndex, ...(clickCount ? { clickCount } : {}) });
const noInspect = async () => null;

function playRun(command = 'play the first song in Apple Music') {
  const v = desktopVerification(command, { actionRequested: true, destination: null, clickRequested: false });
  v.record('win_get_window_state', { windowId: WIN }, state(false), true);
  return v;
}

describe('desktop verification for outcome requests', () => {
  it('does not treat selecting a song row as proof that it plays', async () => {
    const v = playRun();
    assert.equal(await v.guard('win_click', click(1), noInspect), undefined);
    v.record('win_click', click(1), { ok: true }, false);
    v.record('win_get_window_state', { windowId: WIN }, state(true), true);
    assert.equal(v.needsCheck, true, 'a selection change must not verify "play"');
    assert.match(v.hint, /win_see_screen/);
    assert.match(v.hint, /double-click/);
  });

  it('refuses the identical no-effect click but allows a double-click or the Play button', async () => {
    const v = playRun();
    v.record('win_click', click(1), { ok: true }, false);
    // Before any inspection the next click is held back.
    assert.match(await v.guard('win_click', click(2), noInspect), /unverified|Inspect this window/);
    v.record('win_get_window_state', { windowId: WIN }, state(true), true);
    assert.match(await v.guard('win_click', click(1), noInspect), /double-click/);
    assert.equal(await v.guard('win_click', click(1, 2), noInspect), undefined);
    assert.equal(await v.guard('win_click', click(2), noInspect), undefined);
  });

  it('verifies once the screen shows the outcome', () => {
    const v = playRun();
    v.record('win_click', click(1, 2), { ok: true }, false);
    v.record('win_see_screen', { windowId: WIN }, {
      window: { id: WIN }, outcome: 'verified', guidance: 'VERIFIED: the player shows First song playing with a pause button.',
    }, true);
    assert.equal(v.needsCheck, false);
  });

  it('tailors the no-effect hint after a double-click and treats app names as names', async () => {
    const v = playRun();
    v.record('win_click', click(1, 2), { ok: true }, false);
    v.record('win_get_window_state', { windowId: WIN }, state(true), true);
    assert.match(await v.guard('win_click', click(1, 2), noInspect), /double-click had no visible effect/);
    const store = desktopVerification('open Play Store', { actionRequested: true, destination: null, clickRequested: false });
    store.record('win_get_window_state', { windowId: WIN }, state(false), true);
    store.record('win_click', click(1), { ok: true }, false);
    store.record('win_get_window_state', { windowId: WIN }, state(true), true);
    assert.equal(store.needsCheck, false);
  });

  it('keeps UIA change as proof for plain click requests', () => {
    const v = desktopVerification('click the first song', { actionRequested: true, destination: null, clickRequested: true });
    v.record('win_get_window_state', { windowId: WIN }, state(false), true);
    v.record('win_click', click(1), { ok: true }, false);
    v.record('win_get_window_state', { windowId: WIN }, state(true), true);
    assert.equal(v.needsCheck, false);
  });
});

describe('island tool routing with real goal titles', () => {
  const titles = ['apartamentos', 'Relie Core Speaking Capabilities', 'Verify follow-up fixes addressing all 5 findings'];
  const desktop = (p) => brainTools(p, [], [], titles).every(t => t.function.name.startsWith('win_'));

  it('sends app and media requests that name no goal to desktop tools', () => {
    for (const p of ['Relie, open up all music.', 'play something good in Apple Music', 'Open Spotify', 'abre la calculadora']) {
      assert.ok(desktop(p), p);
    }
  });

  it('keeps Relie tools when the target names a goal or session, or is only a pronoun', () => {
    for (const p of ['open the apartment search', 'open relie core speaking', 'close it', 'start a session to fix tests']) {
      assert.ok(!desktop(p), p);
    }
  });

  it('never narrows work requests, list ordinals or short names', () => {
    for (const p of ['start fixing the tests', 'start working on auth', 'open the first one', 'abre el segundo',
      'open the API', 'open bug', 'muestra mis proyectos']) {
      assert.ok(!desktop(p), p);
    }
  });

  it('ignores goal talk in history for a named app', () => {
    const history = [{ role: 'assistant', content: 'Goal "Evaluate Video Games" started.' }];
    assert.ok(brainTools('open Apple Music', [], history, () => titles).every(t => t.function.name.startsWith('win_')));
  });

  it('keeps the old behaviour when titles are unavailable', () => {
    assert.ok(brainTools('open the apartment search').some(t => t.function.name === 'list_goals'));
  });
});
