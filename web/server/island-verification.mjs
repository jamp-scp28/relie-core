import { asAddress, browserName, focusedAddress, matchesDestination, webDocument } from './island-navigation.mjs';

const unresolved = /\b(?:still loading|hasn['’]t loaded|not (?:loaded|visible|verified|open)|unable|failed|couldn['’]t|cannot (?:see|confirm|verify)|can['’]t (?:see|confirm|verify)|try again|sigue cargando|no (?:pude|se pudo|está visible|ha cargado))\b/i;
const targetId = args => Number(args?.windowId ?? args?.id);
const keyIsEnter = (name, args) => name === 'win_press_key' && /^(return|enter)$/i.test(args.key);
const isClick = (name, args) => name === 'win_click'
  || (name === 'win_perform_action' && /^(invoke|press|select|toggle)$/i.test(args.action));
// Requests judged by what happens (music plays, video starts), not by a control changing.
// "Play Store" / "Apple Watch" are names, not outcomes.
const OUTCOME_RE = /\b(?:play(?! store)|plays|playing|reproduce|reproducir|pon(?:er)? (?:m[uú]sica|una canci[oó]n|algo)|listen|escucha|(?<!apple )watch(?! app)|start (?:the |a )?(?:song|video|track|music|playlist|station|radio))\b/i;
const clickKey = (name, args) => `${name}:${targetId(args)}:${args.elementIndex ?? `${args.x},${args.y}`}:${args.action ?? ''}:${args.mouseButton ?? 'left'}:${args.clickCount ?? 1}`;
const noEffectHint = args => (args.clickCount ?? 1) > 1
  ? 'That double-click had no visible effect, so do not repeat it. Click the item\'s Play/Open button, or check with win_see_screen whether it is just slow.'
  : 'That click had no visible effect, so do not repeat it. A single click on a list row, song, file or card usually only selects it: double-click it (clickCount 2) or click its Play/Open button instead.';

function windowMatches(action, w) {
  if (!w) return false;
  switch (action) {
    case 'minimize': return !!w.minimized;
    case 'maximize': return !!w.maximized;
    case 'restore': return !w.minimized && !w.maximized;
    case 'activate': return !w.minimized;
    default: return false;
  }
}

function launchMatches(app, w) {
  const normalize = s => String(s).toLowerCase().replace(/\.exe$/, '').replace(/[^a-z0-9]/g, '');
  const wanted = normalize(app);
  const exe = normalize(w.app.split(/[\\/]/).pop());
  return wanted && exe && (wanted === exe || wanted.endsWith(exe)
    || (wanted === 'microsoftedge' && exe === 'msedge') || normalize(w.title).endsWith(wanted));
}

function changed(before, after, args) {
  if (!before || !after?.accessibility?.tree?.trim()) return false;
  if (before.window.app !== after.window.app) return false;
  if (before.window.title !== after.window.title) return true;
  const previous = before.accessibility.controls?.[args.elementIndex];
  if (previous) {
    const current = after.accessibility.controls?.find(c => c.name === previous.name && c.role === previous.role
      && (c.document == null) === (previous.document == null));
    return !current || previous.state !== current.state || previous.value !== current.value
      || previous.enabled !== current.enabled || (!previous.focused && current.focused);
  }
  return before.accessibility.tree !== after.accessibility.tree
    || before.accessibility.focused_element !== after.accessibility.focused_element;
}

/** Per-turn evidence only. A window listing cannot certify a click, and a read
 * for a different HWND cannot satisfy an outstanding action. */
export function desktopVerification(command, { actionRequested, destination, clickRequested }) {
  const navigating = !!destination;
  const snapshots = new Map();
  const screenshots = new Map();
  const label = clickRequested && /\bclick (?:on )?(?:the )?["“]?([\wáéíóúñ -]+?)["”]?(?: button| link| tab)?(?: in | on | and |[.!?]|$)/i.exec(command)?.[1].trim().toLowerCase();
  const pending = new Map();
  const addresses = new Map();
  const launches = new Set();
  const failures = new Set();
  const outcome = OUTCOME_RE.test(command);
  let acted = false, clicked = false, navigated = false;

  function read(name, result) {
    if (name === 'win_list_windows') {
      for (const w of result.windows) {
        for (const app of launches) if (launchMatches(app, w)) launches.delete(app);
        const op = pending.get(w.id);
        if (op?.name === 'win_window_action' && windowMatches(op.args.action, w)) pending.delete(w.id);
      }
      return;
    }
    const w = result?.window;
    if (!w?.id) return;
    const id = w.id;
    const op = pending.get(id);
    const address = addresses.get(id);
    if (name === 'win_see_screen') screenshots.set(id, result);
    if (name === 'win_get_window_state') {
      snapshots.set(id, result);
      if (address?.submitted && browserName(w.app) === address.app) {
        const page = webDocument(result);
        if (page?.controls.some(c => c.enabled && /^(Button|Link|Edit|ComboBox|TabItem)$/.test(c.role))
            && matchesDestination(address.url, page.url)) {
          addresses.delete(id);
          navigated = true;
          if (op?.navigation) pending.delete(id);
        }
      }
    }
    if (!op || op.navigation || addresses.has(id)) return;
    op.inspected = true;
    if (op.name === 'win_window_action') {
      if (windowMatches(op.args.action, w)) pending.delete(id);
    } else if (name === 'win_see_screen') {
      if (result.outcome === 'verified' && !unresolved.test(result.guidance)) pending.delete(id);
    } else if (name === 'win_get_window_state' && changed(op.before, result, op.args)) {
      // Selecting a song row changes UIA state but does not play it; an outcome
      // request is only done when the screen shows it.
      if (!(outcome && isClick(op.name, op.args))) pending.delete(id);
    }
  }

  return {
    get pendingAddress() { return addresses.values().next().value; },
    get needsCheck() {
      return !!(pending.size || addresses.size || launches.size || failures.size
        || (actionRequested && !acted) || (clickRequested && !clicked) || (navigating && !navigated));
    },
    get attempted() { return acted || failures.size > 0 || actionRequested; },
    awaitingChange(id) {
      const op = pending.get(id);
      return !!addresses.get(id)?.submitted || (!!op?.before && !op.navigation && op.name !== 'win_window_action');
    },
    clickSource(id) {
      return { screenshot: screenshots.get(Number(id)), explicitPoint: /\d+\s*(?:,|by|x)\s*\d+/i.test(command) };
    },
    get hint() {
      const address = this.pendingAddress;
      if (address) return address.submitted
        ? 'Inspect win_get_window_state in the same window for the loaded destination. Do not resubmit.'
        : 'The address has not been submitted. Check focus, then press Return once and inspect the loaded page.';
      if (clickRequested && !clicked) return 'The requested click has not succeeded. Find the actual page control with win_get_window_state. Do not click a browser toolbar item instead.';
      if (navigating && !navigated) return 'Navigation is incomplete. Open a new tab, focus the address bar, type the URL and submit with Return.';
      if (!acted) return 'No desktop action has succeeded. Use the Windows tools to carry out the request if possible.';
      if (outcome && [...pending.values()].some(op => isClick(op.name, op.args))) {
        return 'Check the requested outcome with win_see_screen on window(s) ' + [...pending.keys()].join(', ')
          + ' (for music or video, the player must show it playing). If it is not happening, '
          + 'double-click the item or press its Play button rather than repeating the same click.';
      }
      return 'Inspect the affected window(s) ' + [...pending.keys()].join(', ') + ' with win_get_window_state or win_see_screen. A window list alone cannot verify an input.';
    },
    visualCheck(id) {
      return (id ? pending.has(Number(id)) : pending.size) ? command : null;
    },
    uncertain(text) { return this.attempted && unresolved.test(text); },

    async guard(name, args, inspect) {
      const id = targetId(args);
      if (Number.isInteger(args.elementIndex) && !snapshots.get(id)?.accessibility.tree
          .split('\n').some(line => line.trimStart().startsWith('[' + args.elementIndex + '] '))) {
        return 'Inspect this window again with win_get_window_state before using an element index.';
      }
      if (label && isClick(name, args)) {
        const controls = snapshots.get(id)?.accessibility.controls ?? [];
        const matches = controls.flatMap((c, index) => c.enabled && c.name.toLowerCase() === label
          && /^(Button|Link|TabItem|MenuItem|CheckBox|RadioButton)$/.test(c.role) ? [index] : []);
        if (matches.length && !matches.includes(args.elementIndex)) {
          return 'The requested control is at a different index. Recheck its name and window before clicking.';
        }
      }
      const op = pending.get(id);
      if (op && isClick(op.name, op.args) && (name === 'win_window_action' || isClick(name, args))) {
        if (!op.inspected) {
          return 'The previous click is unverified. Inspect its result before clicking again or switching windows.';
        }
        // Inspected and still not done: allow a different approach, never the same click.
        if (isClick(name, args) && clickKey(name, args) === clickKey(op.name, op.args)) return noEffectHint(args);
      }
      if (navigating && !navigated && isClick(name, args)) {
        return 'Inspect the loaded destination page before clicking a control.';
      }
      const entry = ['win_type_text', 'win_paste', 'win_set_value'].includes(name);
      const address = addresses.get(id);
      if (!navigating && !address && !(entry && asAddress(args.text ?? args.value)
          && /\b(?:open|browse|load|go to|navigate|visit|search|abre|busca|visita)\b/i.test(command))) return;
      if (entry || keyIsEnter(name, args)) {
        const url = entry ? asAddress(args.text ?? args.value) : address?.url;
        if (!url) {
          if (!navigated) return 'Navigate in the address bar first. Do not type into or submit the active page.';
          return;
        }
        if (entry && destination && !matchesDestination(destination, url)) {
          return 'The proposed URL does not match the requested destination.';
        }
        if (entry && /[\r\n]/.test(args.text ?? args.value)) return 'Use a separate Return after verifying the address.';
        if (!entry && address.submitted) return 'Already submitted. Inspect the destination before acting again.';
        const state = await inspect(id);
        const bar = focusedAddress(state);
        if (!browserName(state?.window?.app) || !bar || state.window.id !== id
            || (name === 'win_set_value' && state.accessibility.controls[args.elementIndex] !== bar)
            || (!entry && (address.app !== browserName(state.window.app) || asAddress(bar.value)?.href !== url.href))) {
          return 'The intended browser address bar or URL is not focused. Check the window, then use Control+l.';
        }
        snapshots.set(id, state);
      }
    },

    record(name, args, result, readOnly) {
      const id = targetId(args);
      if (result?.needsConfirmation) return;
      if (result?.error) {
        if (name === 'win_get_window_state') snapshots.delete(id);
        if (!readOnly) failures.add(name);
        return;
      }
      if (readOnly) return read(name, result);
      acted = true;
      failures.delete(name);
      if (isClick(name, args)) clicked = true;
      if (name === 'win_launch_app') {
        launches.add(args.app);
        return;
      }
      const before = snapshots.get(id);
      snapshots.delete(id);
      screenshots.delete(id);
      // The native close operation waits until the handle disappears. A clipped
      // list of visible windows could never prove absence.
      if (name === 'win_window_action' && args.action === 'close') {
        pending.delete(id);
        return;
      }
      let navigation = false;
      if (browserName(before?.window.app) && focusedAddress(before)
          && ['win_type_text', 'win_paste', 'win_set_value'].includes(name)) {
        const url = asAddress(args.text ?? args.value);
        if (url) {
          addresses.set(id, { url, app: browserName(before?.window.app), submitted: false });
          navigation = true;
        }
      } else if (keyIsEnter(name, args) && addresses.has(id)) {
        addresses.get(id).submitted = true;
        navigation = true;
      }
      pending.set(id, { name, args, before, navigation });
    },
  };
}
