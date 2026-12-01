import readline from 'node:readline';
import { listProjects } from '../infra/db/projects.mjs';
import { getSession, getTurns } from '../infra/db/sessions.mjs';
import { buildSources, emptyInput, inputKey, renderInputLine, renderSuggestions, suggestions } from './input.mjs';
import { buildTranscriptLines } from './views/transcript.mjs';

/**
 * A chat window for one Relie session: the live transcript plus a prompt line that sends
 * messages through the running Relie server. Meant to run in its own terminal window
 * (`relie chat <id>`, opened from the cockpit with `w`).
 */

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  clearScreen: '\x1b[2J\x1b[H',
};

/** Pure frame renderer. `scroll` = lines up from the bottom (0 = follow the newest turn). */
export function renderChat({ session = {}, turns = [], input = emptyInput(), sources = {}, scroll = 0, status = '', width = 80, height = 24 } = {}) {
  const w = Math.max(30, width || 80);
  const h = Math.max(10, height || 24);
  const title = session.shortTitle || session.title || session.id || 'Chat';
  const running = session.status === 'running';
  const head = `${ANSI.bold}${title}${ANSI.reset} ${ANSI.dim}[${session.engine ?? '?'}] ${session.project ?? 'General'}${session.goalId ? ` · goal #${session.goalId}` : ''}${ANSI.reset} ${running ? `${ANSI.green}● running${ANSI.reset}` : `${ANSI.dim}(${session.status ?? '?'})${ANSI.reset}`}`;
  const rule = `${ANSI.dim}${'─'.repeat(w)}${ANSI.reset}`;

  const popup = renderSuggestions(input, sources, { width: w });
  const footer = [
    rule,
    renderInputLine(input, { width: w, placeholder: running ? 'Message (queues after the current turn)…' : 'Message…  /skill  @repo' }),
    ...popup,
    status ? `${ANSI.yellow}${status}${ANSI.reset}` : `${ANSI.dim}Enter send · PgUp/PgDn scroll · End follow · Esc/Ctrl+C close${ANSI.reset}`,
  ];
  const bodyHeight = Math.max(1, h - 2 - footer.length);
  const all = buildTranscriptLines(turns, w);
  const maxScroll = Math.max(0, all.length - bodyHeight);
  const s = Math.max(0, Math.min(scroll, maxScroll));
  const end = all.length - s;
  const body = all.slice(Math.max(0, end - bodyHeight), end);
  while (body.length < bodyHeight) body.unshift('');
  return [head, rule, ...body, ...footer].join('\n');
}

function setRaw(stdin, on) {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(on);
}

/** Runs the interactive chat window until Esc / Ctrl+C. */
export async function runChat({ db, id, api, stdin = process.stdin, stdout = process.stdout, refreshMs = 1500 } = {}) {
  let session = getSession(db, id);
  if (!session) throw new Error(`Session not found: ${id}`);
  let turns = getTurns(db, id);
  let input = emptyInput();
  let scroll = 0;
  let status = api?.available?.() ? '' : 'Relie is not running: you can read this chat but not send to it';
  let sources = buildSources({ projects: safe(() => listProjects(db), []) });
  let sending = false;

  if (stdout.isTTY) stdout.write(`\x1b]0;${(session.shortTitle || session.title || id).replace(/[\x00-\x1f]/g, '')}\x07`);

  const draw = () => {
    stdout.write(
      `${ANSI.clearScreen}${renderChat({ session, turns, input, sources, scroll, status, width: stdout.columns, height: stdout.rows })}`,
    );
  };

  // Completion lists come from the server; the window works without them.
  if (api?.available?.()) {
    Promise.all([api.skills().catch(() => []), api.links().catch(() => []), api.plugins().catch(() => [])]).then(
      ([skills, links, plugins]) => {
        sources = buildSources({ skills, links, plugins, projects: safe(() => listProjects(db), []) });
        draw();
      },
    );
  }

  readline.emitKeypressEvents(stdin);
  setRaw(stdin, true);
  stdin.resume?.();
  draw();

  await new Promise((resolve) => {
    const timer = refreshMs > 0
      ? setInterval(() => {
          const next = getSession(db, id);
          const nextTurns = getTurns(db, id);
          const changed = nextTurns.length !== turns.length || next?.status !== session.status;
          session = next ?? session;
          turns = nextTurns;
          if (changed) draw();
        }, refreshMs)
      : null;

    const stop = () => {
      if (timer) clearInterval(timer);
      stdin.off('keypress', onKey);
      setRaw(stdin, false);
      if (stdin === process.stdin) stdin.pause?.();
      resolve();
    };

    const onKey = async (str, key = {}) => {
      if (key.ctrl && key.name === 'c') return stop();
      const open = suggestions(input, sources).items.length > 0;
      if (!open) {
        if (key.name === 'escape' && !input.text) return stop();
        const page = Math.max(1, (stdout.rows || 24) - 8);
        const scrollKeys = { pageup: page, pagedown: -page, home: 1e9, end: -1e9 };
        if (key.name in scrollKeys || (!input.text && (key.name === 'up' || key.name === 'down'))) {
          const delta = scrollKeys[key.name] ?? (key.name === 'up' ? 1 : -1);
          scroll = Math.max(0, scroll + delta);
          return draw();
        }
      }
      const res = inputKey(input, str, key, sources);
      input = res.state;
      if (res.cancel) {
        input = emptyInput();
        return draw();
      }
      if (res.submit) {
        if (!api?.available?.()) {
          status = 'Relie is not running: start the app to send messages';
          return draw();
        }
        if (sending) return;
        sending = true;
        const text = res.submit;
        input = emptyInput();
        status = 'Sending…';
        draw();
        try {
          await api.sendMessage(id, text);
          status = '';
          scroll = 0;
        } catch (err) {
          input = emptyInput(text);
          status = `Not sent: ${err?.message ?? err}`;
        } finally {
          sending = false;
          turns = getTurns(db, id);
          session = getSession(db, id) ?? session;
          draw();
        }
        return;
      }
      if (res.handled) {
        status = status.startsWith('Relie is not running') ? status : '';
        draw();
      }
    };
    stdin.on('keypress', onKey);
  });
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
