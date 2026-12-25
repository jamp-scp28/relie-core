/** The map folds into a session switcher. Only changing session replaces the chat host. */
import { h, mount } from '../../lib/h.mjs';
import { reveal } from '../../lib/motion.mjs';
import { STATE_LABEL, isWaiting, mapSummary } from '../../lib/study-model.mjs';
import { sessionDisplayTitle } from '../../lib/goals.mjs';
import { pad, syncMotion } from './svg.mjs';

const div = (name, ...children) => h('div', { class: name }, ...children);
const button = (cls, title, onClick, ...children) =>
  h('button', { type: 'button', class: cls, title, 'aria-label': title, onClick }, ...children);
const small = (text) => h('small', null, text);
const art = (box, content) => h('span', { class: 'sc-art', 'aria-hidden': 'true',
  html: '<svg viewBox="' + box + '" preserveAspectRatio="none">' + content + '</svg>' });

export function createChatPanel({ doc, actions, act, drawer, resolveDecision }) {
  const nav = div('sc-nav');
  const topic = div('sc-topic');
  const notice = div('sc-notice');
  const host = div('sc-host');
  const thread = div('sc-thread', topic, notice, host);
  const body = div('sc-body', nav, thread);
  const folded = new Set();
  const defs = div('sc-defs');
  const root = div('study-chat', defs, body);
  const memory = new Map();
  const recent = new Map();
  let active = null, controller = null, vm, st, K, current;
  let side = 'graph', focused = false, mobileNav = false;
  let choice = null, lastKey = null, palette = null, navPalette = null;

  function close(retain = false) {
    controller?.close({ retain });
    controller = null;
    active = null;
    if (!retain) host.replaceChildren();
    thread.inert = retain;
  }
  function suspend() {
    close();
    side = 'graph';
    focused = mobileNav = false;
    lastKey = choice = palette = null;
    defs.replaceChildren();
  }
  function show(mode) {
    const changed = !st.rightOpen && (side !== mode || focused || mobileNav);
    side = mode;
    focused = false;
    mobileNav = mode !== 'graph';
    if (st.rightOpen) actions.toggleRightPanel();
    else draw();
    if (changed) {
      const returning = mode === 'graph' && doc.defaultView?.matchMedia?.('(max-width: 820px)').matches;
      reveal(returning ? thread : nav, { x: returning || mode !== 'graph' ? 5 : -5 });
    }
  }
  function select(b) { act('node:' + b.key); }
  function mark(b) {
    return art('-16 -16 32 32', K.symbol(0, 0, b.state, isWaiting(b.state) ? 0.35 : 0.63));
  }
  function label(b) {
    const prefix = b.wave ? 'Wave ' + pad(b.wave) : b.kind === 'Main' || b.kind === 'Coordinator' ? b.kind : '';
    return div('sc-label', h('strong', null, b.name),
      h('small', null, prefix && prefix + '  /  ',
        h('span', { style: { color: K.stateColor(b.state) } }, STATE_LABEL[b.state]),
        memory.get(b.sessionId)?.draft ? ' · Draft' : ''));
  }
  function row(b) {
    return button('sc-row' + (b.key === current?.key ? ' selected' : ''), b.name,
      () => select(b), mark(b), label(b));
  }
  function sessions() {
    if (!vm.map.groups.length) return div('sc-items', vm.all.map(row));
    const group = (batch) => {
      const key = batch.key;
      const open = !folded.has(key);
      const toggle = button('sc-row sc-batch', batch.name, () => {
        if (open) folded.add(key);
        else folded.delete(key);
        drawNav();
      }, mark(batch), div('sc-label', h('strong', null, batch.name), small((batch.agents ? 'Agents' : 'Batch ' + batch.batchId) + ' / ' + batch.desc)), open ? '−' : '+');
      toggle.setAttribute('aria-expanded', String(open));
      return div('sc-group', toggle, open ? div('sc-children',
        batch.agents ? batch.members.map(row) : batch.waves.map((w) => w.rows.map(row)),
        batch.agents ? null : button('sc-row sc-controls', 'Open batch ' + batch.batchId, () => act('batch:' + batch.batchId), 'Batch controls ↗')) : null);
    };
    const coordinators = new Set(vm.map.groups.filter(g => g.agents).map(g => g.parent.id));
    return div('sc-items', vm.all.filter(b => b.batchId == null && !b.agentGroup && !coordinators.has(b.sessionId)).map(row), vm.map.groups.map(group));
  }
  function graph() {
    if (vm.map.groups.length) return sessions();
    const main = vm.map.mainBranch;
    const branches = vm.all.filter((b) => b.kind !== 'Main');
    if (!main || branches.length > 6) return div('sc-items', vm.all.map(row));
    const children = [];
    let lines = '';
    branches.forEach((b, i) => {
      const y = 201 + (i - (branches.length - 1) / 2) * Math.min(93, 344 / Math.max(1, branches.length - 1));
      const on = current?.key === b.key;
      const color = K.stateColor(b.state);
      lines += b.state === 'queued'
        ? K.p('M103 215C131 215 125 ' + y + ' 151 ' + y, K.P.muted, 1, 0.85, 'stroke-dasharray="2 5"')
        : K.cable(104, 201 + (y - 201) * 0.2, 159, y, color, on ? 1 : 0.55, on ? 13 : 8, on);
      const item = button('sc-twig' + (on ? ' selected' : ''), b.name + ' · ' + STATE_LABEL[b.state],
        () => select(b), mark(b), label(b), on ? '→' : '');
      item.style.top = (y / 410 * 100) + '%';
      item.style.setProperty('--mark', color);
      children.push(item);
    });
    const core = button('sc-core' + (branches.length ? '' : ' solo'), main.name, () => select(main),
      art('-98 -98 196 196', K.core(0, 0, 0.94)), h('strong', null, 'Main session'),
      small(memory.get(main.sessionId)?.draft ? 'Draft' : current?.key === main.key ? 'Selected' :
        vm.decisions.some((d) => d.sessionId === main.sessionId) ? 'Needs you' : 'Coordinator'));
    return div('sc-graph-wrap', div('sc-graph', art('0 0 400 410', lines), core, children));
  }

  // While a session streams, the store updates many times a second. Rebuild the switcher (with its
  // logo and cables) only when something it shows changed, or it flickers.
  let navSig = null;
  function navSignature() {
    return JSON.stringify([side, current?.key, vm.goal?.id, vm.goalLoading, mapSummary(vm.map), [...folded],
      vm.all.map((b) => [b.key, b.name, b.state, b.wave, b.batchId, Boolean(memory.get(b.sessionId)?.draft)]),
      vm.map.groups.map((g) => [g.key, g.name, g.desc, g.batchId]), vm.map.mainBranch?.key,
      vm.decisions.map((d) => d.sessionId), Boolean(memory.get(vm.map.mainBranch?.sessionId)?.draft)]);
  }
  function drawNav() {
    const sig = navSignature();
    if (sig === navSig && nav.childElementCount && palette === navPalette) return;
    navSig = sig;
    navPalette = palette;
    const offset = nav.querySelector('.sc-items')?.scrollTop;
    const heading = vm.goalLoading ? 'Loading sessions…' : mapSummary(vm.map);
    const content = side === 'batch' ? sessions() : graph();
    nav.replaceChildren(div('sc-bar', small(heading),
      side === 'graph' ? button('sc-icon', 'Full map', () => act('home'), '⛶') :
        button('sc-icon', 'Back to sessions', () => show('graph'), '×'),
      button('sc-icon sc-mobile', 'Return to chat', () => show('graph'), '↩')), content);
    syncMotion(nav);
    if (offset != null) content.scrollTop = offset;
    if (current?.key !== lastKey) content.querySelector('.sc-row.selected')?.scrollIntoView({ block: 'nearest' });
  }

  function decision(d) {
    const selected = choice?.key === d.key && d.choices.find((c) => c.id === choice.id);
    const options = d.choices.filter((c) => c.id !== 'session').map((c) =>
      button('btn btn-small' + (c === selected ? ' btn-primary' : ''), c.desc, () => {
        choice = { key: d.key, id: c.id };
        draw();
      }, c.title));
    return div('sc-decision' + (d.kind === 'failed' ? ' failed' : ''), h('strong', null, d.title),
      div('sc-context', d.context), div('sc-options', options),
      selected ? div('sc-confirm', selected.desc, button('btn btn-small btn-primary', 'Confirm ' + selected.title,
        () => { choice = null; void resolveDecision(vm, d, selected.id); draw(); }, d.primary?.[selected.id] || 'Confirm')) : null);
  }
  function drawHeading() {
    const b = current;
    const g = vm.goal;
    const sid = b?.sessionId;
    topic.replaceChildren(...[
      g && button('sc-icon sc-mobile', 'Show sessions', () => {
        mobileNav = true;
        draw();
        reveal(nav, { x: -6 });
      }, '☰'),
      div('sc-label', small([b?.wave ? 'Wave ' + pad(b.wave) : b?.kind || 'Session',
        b?.taskId && 'Task ' + b.taskId, STATE_LABEL[b?.state], b?.model].filter(Boolean).join('   /   ')),
        h('strong', { title: b?.name ?? '' }, b?.name || 'Session')),
      g && button('sc-icon sc-desktop', focused ? 'Show sessions' : 'Focus conversation', () => {
        focused = !focused;
        if (st.rightOpen) actions.toggleRightPanel();
        else draw();
        reveal(focused ? thread : nav, { x: focused ? 5 : -5, opacity: .65 });
      }, focused ? '↙' : '⛶'),
    ].filter(Boolean));
    const pending = vm.decisions.filter((x) =>
      x.kind !== 'approval' && x.kind !== 'pause' && x.kind !== 'blocked' && x.kind !== 'resuming' &&
      (x.branchKey === b?.key || (sid && x.sessionId === sid)));
    notice.replaceChildren(...pending.map(decision));
  }
  function draw() {
    const b = current;
    const g = vm.goal;
    const sid = b?.sessionId;
    const isList = Boolean(g) && !focused && !st.rightOpen;
    root.classList.toggle('sc-focus', !g || (focused && !st.rightOpen));
    root.classList.toggle('sc-browse', Boolean(g) && (mobileNav || st.rightOpen));
    nav.hidden = !isList;
    nav.inert = Boolean(vm.goalLoading);
    if (isList && (!nav.inert || !nav.firstChild)) drawNav();
    if (active !== sid) close(Boolean(active && sid && host.firstChild));
    if (!thread.inert) drawHeading();
    if (!sid) {
      const deps = vm.all.filter((x) => x.batchId === b?.batchId && x.wave && x.wave === b?.wave - 1 && x.state !== 'done');
      mount(host, div('sc-items', h('h3', null, b?.desc || 'No session yet'),
        h('p', null, 'The conversation will be available when the task starts.'),
        deps.length ? deps.map(row) : vm.map.mainBranch ? row(vm.all[0]) : null));
    } else if (!controller) {
      active = sid;
      if (g) recent.set(g.id, sid);
      if (!memory.has(sid)) memory.set(sid, {});
      controller = actions.mountSessionChat(sid, {
        host, memory: memory.get(sid),
        onSwap() {
          thread.inert = false;
          drawHeading();
          reveal(topic, { y: 4, duration: 200 });
        },
      });
    }
  }
  function render(model, state, kit) {
    vm = model; st = state; K = kit;
    if (palette !== kit) {
      palette = kit;
      defs.innerHTML = '<svg width="0" height="0">' + K.defs + '</svg>';
    }
    if (!body.contains(drawer)) body.insertBefore(drawer, thread);
    const id = st.study.chatId;
    const session = st.sessions.find((s) => s.id === id) ?? st.study.chatSummary;
    current = (id ? vm.all.find((b) => b.sessionId === id) : vm.findBranch(st.study.node)) ??
      (id ? { sessionId: id, key: 's:' + id, name: sessionDisplayTitle(session, { goal: vm.goal }) || id, model: session?.model } : null);
    if (current?.key !== lastKey) {
      if (current?.batchId != null) folded.delete('b:' + current.batchId);
      if (side !== 'batch') side = 'graph';
      mobileNav = false;
      choice = null;
    }
    draw();
    lastKey = current?.key;
  }
  function handleKey(e) {
    const k = e.key;
    if (k === 'Escape' && (focused || mobileNav || side !== 'graph' || st.rightOpen)) show('graph');
    else if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'b') show(side === 'batch' ? 'graph' : 'batch');
    else if (e.ctrlKey || e.metaKey || e.altKey || e.target?.matches?.('input,textarea,select,[contenteditable]')) return false;
    // `[` / `]` step through this goal's sessions; j/k stay with the goal rail.
    else if (k === '[' || k === ']') {
      const n = vm.all.length;
      if (n) select(vm.all[(vm.all.indexOf(current) + (k === ']' ? 1 : n - 1)) % n]);
    } else if (k === 'm') act('home');
    else return false;
    e.preventDefault();
    return true;
  }
  function revealDecision() {
    const el = root.querySelector('.sc-notice:not(:empty), .chat-modal-approvals:not(:empty), .chat-modal-pause:not(:empty)');
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
      el.querySelector?.('.chat-modal-pause-review:not(:disabled)')?.focus?.({ preventScroll: true });
    }
    else void controller?.refresh({ force: true });
  }
  /** Redraw the switcher art on the next render (e.g. once the logo is available locally). */
  function refreshArt() { navSig = null; }
  return { root, thread, nav, render, suspend, handleKey, show, recent, revealDecision, refreshArt };
}
