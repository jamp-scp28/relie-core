/** Local browser operations. Nothing read here is sent to the model. */
const SITES = new Map([
  ['youtube', ['YouTube', 'www.youtube.com']],
  ['facebook', ['Facebook', 'www.facebook.com']],
  ['google', ['Google', 'www.google.com']],
  ['github', ['GitHub', 'github.com']],
  ['gmail', ['Gmail', 'mail.google.com']],
]);

const BROWSERS = new Map([
  ['chrome', 'Google Chrome'], ['brave', 'Brave'], ['msedge', 'Microsoft Edge'], ['firefox', 'Mozilla Firefox'],
]);

export function browserName(app) {
  const stem = String(app).split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
  return BROWSERS.has(stem) ? stem : null;
}

export function asAddress(text) {
  const raw = String(text ?? '').trim();
  if (!/^(?:https?:\/\/|(?:[\w-]+\.)+[a-z]{2,}\b)/i.test(raw) || /\s/.test(raw)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    if (!url.username && !url.password) return url;
  } catch { /* malformed URL */ }
  return null;
}

export function matchesDestination(wanted, actual) {
  return actual && actual.protocol === wanted.protocol
    && actual.host.replace(/^www\./, '') === wanted.host.replace(/^www\./, '')
    && (wanted.pathname === '/' || actual.pathname === wanted.pathname)
    && (!wanted.search || wanted.search === actual.search)
    && (!wanted.hash || wanted.hash === actual.hash);
}

export function webDocument(state) {
  const items = state?.accessibility?.controls ?? [];
  const pages = items.filter(c => c.role === 'Document' && c.document == null && /^https?:\/\//i.test(c.value));
  if (pages.length !== 1) return null;
  const url = asAddress(pages[0].value);
  if (!url) return null;
  const document = items.indexOf(pages[0]);
  const controls = items.flatMap((c, index) => c.document === document ? [{ ...c, index }] : []);
  return { url, controls };
}

export function focusedAddress(state) {
  const acc = state?.accessibility;
  return acc?.controls?.find(c => c.role === 'Edit' && c.enabled && c.focused && c.document == null
    && /address (?:and |or )?(?:search )?bar|address field|barra de direcciones|buscar o (?:escribir|introducir)|search or enter (?:web )?address/i.test(c.name)
    && acc.focused_element === 'Edit "' + c.name + '"');
}

function matchesSiteTitle(name, title) {
  const page = title.replace(/ (?:and \d+ more pages?|y \d+ páginas? más)(?= [—–-] )/i, '');
  if (name === 'Gmail' && / - Gmail [—–-] /i.test(page)) return true;
  return new RegExp('^(?:\\(\\d+\\) )?' + name + '(?:$| [·—–-] )', 'i').test(page);
}

export function requestedDestination(command) {
  const match = /^(?:open|visit|go to|navigate to|abre|abrir|ve a|visita|navega a) (?:the )?(you tube\b|\S+)/i.exec(command);
  const target = match?.[1]?.replace(/[.,!?]$/, '');
  const site = target && SITES.get(key(target));
  return site ? new URL('https://' + site[1] + '/') : asAddress(target);
}

const OPEN = /^(open|go to|visit|abre|abrir|ve a|visita) (you ?tube|facebook|google|github|gmail)(?:\.com)?(?: (?:in|on|en) (chrome|brave|edge|firefox))?$/i;
const HOME = /^(?:click(?: on)? (?:the )?home(?: button| link| icon)?|(?:haz clic|pulsa)(?: en)? (?:el )?(?:botón de )?inicio)(?: (?:in|on|en) (facebook|you ?tube))?$/i;
const key = name => name?.toLowerCase().replace(' ', '');

// Only complete, unambiguous requests qualify. Never infer a new navigation from history.
export function siteRequest(command, previous = '') {
  const clean = command.replace(/[.!?]$/, '').replace(/^(?:(?:can|could|would) you )?(?:please |por favor )?/i, '')
    .replace(/^up on (?=you ?tube$)/i, 'open ');
  const prefix = /^(?:in|on|en) (facebook|you ?tube),? /i.exec(clean);
  const parts = clean.slice(prefix?.[0].length ?? 0).split(/,? (?:and(?: then)?|then|y|luego) /i);
  if (parts.length > 2) return null;
  const open = OPEN.exec(parts[0]);
  const last = parts.at(-1).replace(/^(?:(?:it['’]s fine|okay|ok)[, ]+)?(?:now |ahora )/i, '');
  const click = !open || parts.length === 2 ? HOME.exec(last) : null;
  if ((!open && parts.length > 1) || (!click && (!open || parts.length > 1))) return null;
  const targets = [prefix?.[1], open?.[2], click?.[1]].filter(Boolean).map(key);
  if (!targets.length && click) {
    const prior = OPEN.exec(previous.replace(/[.!?]$/, '').replace(/^(?:please |por favor )?/i, ''));
    if (prior) targets.push(key(prior[2]));
  }
  const target = targets[0];
  if (!target || targets.some(t => t !== target) || (click && !['facebook', 'youtube'].includes(target))) return null;
  const [name, domain] = SITES.get(target);
  const browser = open?.[3]?.toLowerCase();
  return { name, domain, browser: browser === 'edge' ? 'msedge' : browser, open: !!open, home: !!click,
    spanish: /^(abre|abrir|ve a|visita|haz clic|pulsa|en )/i.test(clean) };
}

const homeControl = c => c.enabled && /^(Link|Button|TabItem)$/.test(c.role)
  && /^(Home|Inicio|Principal|Página principal|Página de inicio)$/i.test(c.name);
const isPicker = w => /who.s using|qui[eé]n usa|profile picker|choose.*profile|seleccion.*perfil/i.test(w.title) || w.title === 'Google Chrome';
const newTab = w => /^(new tab|nueva pestaña|pestaña nueva)(?: and \d+ more pages?| y \d+ páginas? más)? [—–-] /i.test(w.title);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function openSite(site, run, language, delay = pause) {
  const es = language === 'es' || (!language && site.spanish);
  const fail = (en, spanish) => ({ verified: false, text: es ? spanish : en });
  const failed = fail('I couldn’t verify that ' + site.name + ' opened.', 'No pude confirmar que se abrió ' + site.name + '.');
  const list = async () => {
    const res = await run('win_list_windows', { limit: 30 });
    return res?.windows?.filter(w => BROWSERS.has(w.app) && (!site.browser || site.browser === w.app));
  };
  const usable = w => !isPicker(w) && [' - ', ' — ', ' – '].some(sep => w.title.endsWith(sep + BROWSERS.get(w.app)));
  let windows = await list();
  if (!windows) return fail('I couldn’t reach the Windows host. Check that Relie Island is running.',
    'No pude acceder a Windows. Comprueba que Relie Island esté en ejecución.');
  if (!windows.length && site.open) {
    let app = BROWSERS.get(site.browser);
    if (!app) {
      // A machine with no open browsers may only have Brave or Edge installed.
      for (const name of BROWSERS.values()) {
        const found = await run('win_list_apps', { query: name });
        if (found?.apps?.some(a => a.name === name)) { app = name; break; }
      }
    }
    const launched = await run('win_launch_app', { app: app || 'Microsoft Edge' });
    if (launched?.error || launched?.needsConfirmation) return failed;
    for (let i = 0; i < 15; i++) {
      await delay(250);
      windows = await list() ?? [];
      if (windows.some(usable)) break;
    }
  }
  const candidates = windows.filter(usable);
  const active = candidates.filter(w => matchesSiteTitle(site.name, w.title));
  const target = site.open ? candidates[0] : active.length === 1 ? active[0] : null;
  if (!target) {
    if (!site.open) return fail('I couldn’t identify one active ' + site.name + ' tab. I didn’t click.',
      'No pude identificar una pestaña activa de ' + site.name + '. No hice clic.');
    return windows.some(isPicker) ? fail('Please choose a browser profile, then ask me again.',
      'Elige un perfil del navegador y vuelve a pedírmelo.') : failed;
  }

  const windowId = target.id;
  const send = async (name, args) => {
    const res = await run(name, { windowId, ...args });
    return !!res && !res.error && !res.needsConfirmation && res.ok !== false;
  };
  const press = key => send('win_press_key', { key });
  const read = async () => {
    const state = await run('win_get_window_state', { windowId });
    const w = state?.window;
    if (!w || w.id !== windowId || browserName(w.app) !== target.app || !usable({ ...w, app: target.app })) return null;
    return state;
  };
  const url = new URL('https://' + site.domain + '/');
  if (site.open) {
    if (!await press('Control+t')) return failed;
    let ready = false;
    for (let i = 0; i < 12; i++) {
      await delay(100);
      const w = (await list())?.find(w => w.id === windowId && w.app === target.app && usable(w));
      if (w && newTab(w)) { ready = true; break; }
    }
    if (!ready || !await press('Control+l')) return failed;
    let focused = false;
    for (let i = 0; i < 4; i++) {
      await delay(100);
      const state = await read();
      if (!state || !newTab(state.window)) return failed;
      if (focusedAddress(state)) { focused = true; break; }
    }
    if (!focused || !await send('win_type_text', { text: url.href })) return failed;
    await delay(100);
    const typed = await read();
    if (!typed || !newTab(typed.window) || asAddress(focusedAddress(typed)?.value)?.href !== url.href
        || !await press('Return')) return failed;
  } else if (!await send('win_window_action', { action: 'activate' })) return failed;

  // Browser title changes can precede creation of the document and its UIA descendants.
  // Poll only reads. A delayed click must never cause the command to be replayed.
  let opened = false, clicked = null;
  const deadline = Date.now() + 8500;
  for (let i = 0; i < 24 && Date.now() < deadline; i++) {
    await delay(i < 3 ? 150 : 300);
    const state = await read();
    if (!state) break;
    const page = webDocument(state);
    if (!page || !matchesDestination(url, page.url) || !matchesSiteTitle(site.name, state.window.title)
        || /^(?:loading|cargando)\b/i.test(page.controls.find(c => c.role === 'Text')?.name ?? '')
        || !page.controls.some(c => c.enabled && /^(Button|Link|Edit|TabItem)$/.test(c.role))) continue;
    opened = true;
    if (!site.home) return { verified: true, text: es ? 'Se abrió ' + site.name + '.' : site.name + ' is open.' };
    const homes = page.controls.filter(homeControl);
    if (homes.length !== 1) continue;
    const home = homes[0];
    if (clicked) {
      const homeActive = /^(?:current=(?:page|true)|selected=true)$/.test(home.state);
      const changed = page.url.pathname !== clicked.path || home.state !== clicked.state || (home.focused && !clicked.focused);
      if (changed && (page.url.pathname === '/' || homeActive)) {
        return { verified: true, text: es ? 'Hice clic en Inicio en ' + site.name + '.' : 'I clicked Home on ' + site.name + '.' };
      }
    } else {
      if (home.role === 'Link' && home.value) {
        const link = asAddress(home.value);
        if (!matchesDestination(url, link) || link.pathname !== '/') break;
      }
      if (!await send('win_click', { elementIndex: home.index })) break;
      clicked = { path: page.url.pathname, state: home.state, focused: home.focused };
    }
  }
  if (clicked) return fail('I clicked Home but couldn’t verify the result.', 'Hice clic en Inicio, pero no pude verificar el resultado.');
  if (opened) return fail(site.name + ' is open, but I couldn’t identify and click Home.', 'Se abrió ' + site.name + ', pero no pude hacer clic en Inicio.');
  return failed;
}
