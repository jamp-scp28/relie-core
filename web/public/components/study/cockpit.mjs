/**
 * The "study" cockpit: the Relie-Study design running on live relie-web data.
 * Owns the view state (`st.study`), builds the view-model (lib/study-model.mjs), draws one SVG
 * per render (views.mjs) and turns `data-do` clicks and keys into the app's existing actions.
 *
 * actions (from main.mjs): currentGoal, selectGoal, openSession, openOmnibar, goalAction, answer,
 * flowAction, openGateModalFor, openPlanForReview, openPauseReviewModalFor, openBatchModalFor,
 * isResuming, toast, setLayout, toggleTheme, toggleCompact, openSpawnForGoal, toggleRightPanel,
 * openConfigModalFor. The outputs panel (classic `side-out`) is hosted in `drawer` by main.mjs.
 */
import { h, mount } from '../../lib/h.mjs';
import { svgIcon } from '../cockpit/shared.mjs';
import { makeKit, readPalette } from './svg.mjs';
import { renderFrame, LIST_PAGE } from './views.mjs';
import { attentionGoals, decisions, goalMap, goalState, goalStateLabel, indexRows, isWaiting, loopTrack, stripGoals } from '../../lib/study-model.mjs';

export const STUDY_DEFAULT = Object.freeze({ view: 'map', node: null, phase: -1, choice: 0, decision: 0, query: '', cursor: 0, list: 0 });
const VIEWS_LABEL = { map: 'Map', batch: 'Batch', index: 'All goals' };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const isEditable = (el) => Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));

export function createStudyCockpit({ doc, win, store, actions }) {
  const art = h('div', { class: 'study-art' });
  const search = h('input', {
    class: 'study-search', type: 'text', 'aria-label': 'Search goals', placeholder: 'Find a goal or project', maxlength: '80', autocomplete: 'off', spellcheck: 'false',
    onInput: (e) => set({ query: e.target.value, cursor: 0 }),
  });
  const toolbar = h('div', { class: 'study-toolbar', role: 'toolbar', 'aria-label': 'Goal actions' });
  const page = h('div', { class: 'study-page' }, art, search, toolbar);
  const frame = h('div', { class: 'study-frame' }, page);
  const drawer = h('div', { class: 'study-drawer' });
  const main = h('div', { class: 'study-main' }, frame, drawer);
  const foot = h('nav', { class: 'study-foot', 'aria-label': 'Views and settings' });
  const root = h('div', { class: 'study-root' }, main, foot);
  let menuOpen = false;

  let kit = null;
  let kitKey = '';
  let lastVm = null;
  let lastView = null;
  let lastHeight = 840;

  const ui = (st = store.getState()) => ({ ...STUDY_DEFAULT, ...(st.study ?? {}) });
  const set = (patch) => store.setState((p) => ({ study: { ...STUDY_DEFAULT, ...(p.study ?? {}), ...patch } }));
  const kitFor = () => {
    const P = readPalette(doc);
    const key = JSON.stringify(P);
    if (key !== kitKey) { kit = makeKit(P); kitKey = key; }
    return kit;
  };

  // ------------------------------------------------------------ view-model
  function loopControl(goal, state, decs, track) {
    if (!goal) return { do: 'new', label: 'New goal', icon: 'plus', title: 'Start a new goal (Ctrl K)' };
    if (state === 'done') return { do: 'reopen', label: 'Reopen goal', icon: 'reopen', tone: 'done' };
    if (isWaiting(state)) return { do: 'review', label: decs.length ? 'Needs decision' : 'Loop waiting', icon: 'wait', tone: state, title: 'Open the decision (Space)' };
    if (actions.isResuming(goal.id)) return { do: 'noop', label: 'Resuming…', icon: 'busy', tone: 'running' };
    const noun = track.kind === 'loop' ? 'loop' : 'goal';
    if (state === 'paused') return { do: 'resume', label: `Resume ${noun}`, icon: 'play', tone: 'paused', title: `Resume (Space)` };
    if (state === 'running') return { do: 'pause', label: `Pause ${noun}`, icon: 'pause', tone: 'running', title: `Pause (Space)` };
    return { do: 'new-session', label: 'Start session', icon: 'play', tone: 'queued', title: 'Start a session for this goal (Space)' };
  }

  function model(st) {
    const u = ui(st);
    const goal = actions.currentGoal() ?? null;
    const detail = goal && st.goalDetail?.goal?.id === goal.id ? st.goalDetail : null;
    const args = { detail, approvals: st.approvals ?? [], sessions: st.sessions ?? [] };
    const state = goal ? goalState(goal, args) : 'queued';
    const map = goalMap(goal, detail, { approvals: st.approvals ?? [] });
    const decs = goal ? decisions(goal, detail, args) : [];
    const track = loopTrack(goal, detail);
    const strip = stripGoals({ goals: st.goals ?? [], pins: st.pins ?? [], approvals: st.approvals ?? [], sessions: st.sessions ?? [], selectedGoalId: st.selectedGoalId, detail }).map((x) => ({ ...x, label: goalStateLabel(x.goal, x.state) }));
    const need = attentionGoals({ goals: st.goals ?? [], approvals: st.approvals ?? [], sessions: st.sessions ?? [], detail });
    const mainB = map.mainBranch ? { ...map.mainBranch, kind: 'Main' } : null;
    const all = [mainB, ...map.branches, ...map.others].filter(Boolean);
    const findBranch = (key) => all.find((b) => b.key === key) ?? null;

    let view = u.view;
    if (view !== 'index' && view !== 'map' && !goal) view = 'map';
    if (view === 'review' && !decs.length) view = 'map';
    const branch = view === 'detail' ? findBranch(u.node) : null;
    if (view === 'detail' && !branch) view = 'map';
    const decisionIdx = clamp(u.decision, 0, Math.max(0, decs.length - 1));
    const decision = decs[decisionIdx] ?? null;
    const choice = clamp(u.choice, 0, Math.max(0, (decision?.choices.length ?? 1) - 1));

    const phase = view === 'batch' && u.phase >= 0 && u.phase < track.stages.length ? u.phase : -1;
    let listRows = all;
    if (phase >= 0) {
      const stage = track.stages[phase];
      if (track.kind === 'waves') listRows = all.filter((b) => b.wave === stage.wave);
      else {
        const ss = new Set((stage.refs?.sessions ?? []).map(String));
        const bs = new Set((stage.refs?.batches ?? []).map(String));
        listRows = all.filter((b) => ss.has(String(b.sessionId)) || bs.has(String(b.batchId)));
      }
    }
    const rows = view === 'index' ? indexRows({ goals: st.goals ?? [], approvals: st.approvals ?? [], sessions: st.sessions ?? [], detail }, u.query) : [];
    const height = win?.innerHeight ?? 900;
    return {
      goal, detail, state, stateLabel: goal ? goalStateLabel(goal, state) : '', map, decisions: decs, decision, decisionIdx, choice, track, strip, need,
      needCount: need.length, selectedId: st.selectedGoalId, view, branch, phase, listRows, listOffset: u.list, findBranch,
      index: { rows, cursor: clamp(u.cursor, 0, Math.max(0, rows.length - 1)) },
      control: loopControl(goal, state, decs, track),
      compact: Boolean(st.studyCompact) || height < 700,
      theme: st.theme, connected: st.connected, error: st.error,
    };
  }

  // ------------------------------------------------------------ actions
  async function resolveDecision(vm, dec, choiceId) {
    const goal = vm.goal;
    const backToMap = () => set({ view: 'map', choice: 0, decision: 0 });
    if (dec.kind === 'approval') {
      backToMap();
      await actions.answer(dec.payload, choiceId !== 'deny', choiceId === 'always');
    } else if (dec.kind === 'failed') {
      const { batch, task } = dec.payload;
      if (choiceId === 'resolve') { backToMap(); await actions.flowAction({ type: 'batch', id: batch.id }, 'resolve'); }
      else if (choiceId === 'batch') actions.openBatchModalFor({ batch });
      else if (task.sessionId) actions.openSession(task.sessionId);
    } else if (dec.kind === 'gate') {
      if (choiceId === 'details') actions.openGateModalFor(dec.payload);
      else { backToMap(); await actions.flowAction({ type: 'gate', id: dec.payload.id }, choiceId === 'approve' ? 'approve_gate' : 'dismiss_gate'); }
    } else if (dec.kind === 'plan') {
      actions.openPlanForReview(dec.payload, goal?.id);
    } else if (dec.kind === 'pause' || dec.kind === 'blocked') {
      if (choiceId === 'resume') { backToMap(); await actions.goalAction('resume', goal); }
      else actions.openPauseReviewModalFor(goal, vm.detail);
    }
  }

  function act(d) {
    const st = store.getState();
    const vm = lastVm ?? model(st);
    const u = ui(st);
    const goal = vm.goal;
    let m;
    if (d === 'noop') return;
    if (d === 'home') return set({ view: 'map', phase: -1, choice: 0, list: 0 });
    if (d === 'index') {
      const rows = indexRows({ goals: st.goals ?? [], approvals: st.approvals ?? [], sessions: st.sessions ?? [], detail: vm.detail }, '');
      return set({ view: 'index', query: '', cursor: Math.max(0, rows.findIndex((r) => r.goal.id === st.selectedGoalId)) });
    }
    if (d === 'clear') { search.value = ''; set({ query: '', cursor: 0 }); search.focus?.(); return; }
    if (d === 'new') return actions.openOmnibar();
    if (d === 'attach-loop') return actions.openConfigModalFor('loops');
    if (d === 'new-session') return actions.openOmnibar(goal ? { goalId: goal.id } : {});
    if (d === 'pause' || d === 'resume' || d === 'reopen') return void actions.goalAction(d, goal);
    if (d === 'attention') {
      if (goal && isWaiting(vm.state) && vm.view !== 'review' && vm.decisions.length) return set({ view: 'review', decision: 0, choice: 0 });
      const list = vm.need;
      if (!list.length) return actions.toast('Nothing needs you right now.');
      const at = list.findIndex((g) => g.id === goal?.id);
      const next = list[(at + 1) % list.length];
      if (next.id === goal?.id) return set({ view: 'review', decision: 0, choice: 0 });
      actions.selectGoal(next.id);
      return set({ view: 'review', decision: 0, choice: 0, node: null, phase: -1, list: 0 });
    }
    if (d === 'review') {
      const at = vm.view === 'detail' && vm.branch ? vm.decisions.findIndex((x) => x.branchKey === vm.branch.key) : -1;
      return set({ view: 'review', decision: Math.max(0, at), choice: 0 });
    }
    if (d === 'main') return set({ view: 'batch', phase: -1, list: 0 });
    if ((m = /^stage(\d+)$/.exec(d))) return set({ view: 'batch', phase: Number(m[1]), list: 0 });
    if (d.startsWith('node:')) {
      const key = d.slice(5);
      const b = vm.findBranch(key);
      const at = b && isWaiting(b.state) ? vm.decisions.findIndex((x) => x.branchKey === key) : -1;
      if (at >= 0) return set({ view: 'review', decision: at, choice: 0, node: key });
      return set({ view: 'detail', node: key });
    }
    if ((m = /^opt(\d+)$/.exec(d))) return set({ choice: Number(m[1]) });
    if (d === 'dec-prev' || d === 'dec-next') {
      const n = vm.decisions.length || 1;
      return set({ decision: (vm.decisionIdx + (d === 'dec-next' ? 1 : n - 1)) % n, choice: 0 });
    }
    if (d === 'approve' && vm.decision) return void resolveDecision(vm, vm.decision, vm.decision.choices[vm.choice]?.id);
    if (d.startsWith('go:')) {
      const id = Number(d.slice(3));
      if (id !== st.selectedGoalId) actions.selectGoal(id);
      return set({ view: 'map', phase: -1, choice: 0, decision: 0, list: 0, node: null });
    }
    if (d === 'list-prev' || d === 'list-next') return set({ list: Math.max(0, u.list + (d === 'list-next' ? LIST_PAGE : -LIST_PAGE)) });
    if (d.startsWith('open:')) return actions.openSession(d.slice(5));
    if (d.startsWith('stop:')) return void actions.flowAction({ type: 'session', id: d.slice(5) }, 'stop');
    if (d.startsWith('batch:')) {
      const batch = (vm.detail?.batches ?? []).find((b) => String(b.id) === d.slice(6));
      if (batch) actions.openBatchModalFor({ batch });
    }
  }

  // ------------------------------------------------------------ keyboard (returns true when handled)
  function handleKey(e) {
    const st = store.getState();
    if (st.omniOpen || st.paletteOpen) return false;
    const vm = lastVm ?? model(st);
    const key = String(e.key ?? '');
    const lower = key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && lower === 'p' && !e.shiftKey) { e.preventDefault(); act(vm.view === 'index' ? 'home' : 'index'); return true; }
    if (e.target === search) {
      const rows = vm.index.rows;
      if (key === 'ArrowDown' || key === 'ArrowUp') { e.preventDefault(); set({ cursor: clamp(vm.index.cursor + (key === 'ArrowUp' ? -1 : 1), 0, Math.max(0, rows.length - 1)) }); return true; }
      if (key === 'Enter') { e.preventDefault(); if (rows[vm.index.cursor]) act(`go:${rows[vm.index.cursor].goal.id}`); return true; }
      if (key === 'Escape') { e.preventDefault(); search.blur?.(); act('home'); return true; }
      return false;
    }
    if (ctrl || e.altKey) return false;
    if (isEditable(e.target)) return false;
    if (key === 'Escape') {
      if (vm.view === 'map') return false;
      act('home');
      return true;
    }
    const focused = e.target?.closest?.('[data-do]');
    if ((key === 'Enter' || key === ' ') && focused && art.contains(focused)) { e.preventDefault(); act(focused.getAttribute('data-do')); return true; }
    if (vm.view === 'index') {
      const rows = vm.index.rows;
      if (key === 'ArrowDown' || key === 'j') { e.preventDefault(); set({ cursor: clamp(vm.index.cursor + 1, 0, Math.max(0, rows.length - 1)) }); return true; }
      if (key === 'ArrowUp' || key === 'k') { e.preventDefault(); set({ cursor: clamp(vm.index.cursor - 1, 0, Math.max(0, rows.length - 1)) }); return true; }
      if (key === 'Enter' && rows[vm.index.cursor]) { act(`go:${rows[vm.index.cursor].goal.id}`); return true; }
      if (key.length === 1 && !e.shiftKey && key !== ' ') { search.focus?.(); return false; }
      return true;
    }
    if (key === '/') { e.preventDefault(); act('index'); return true; }
    if (/^[1-9]$/.test(key)) { const x = vm.strip[Number(key) - 1]; if (x) act(`go:${x.goal.id}`); return true; }
    if (key === ' ') { e.preventDefault(); act(vm.control.do); return true; }
    if (vm.view === 'review' && vm.decision) {
      const n = vm.decision.choices.length;
      if (key === 'ArrowDown' || key === 'j') { e.preventDefault(); set({ choice: (vm.choice + 1) % n }); return true; }
      if (key === 'ArrowUp' || key === 'k') { e.preventDefault(); set({ choice: (vm.choice + n - 1) % n }); return true; }
      if (key === 'ArrowRight' || key === 'ArrowLeft') { act(key === 'ArrowRight' ? 'dec-next' : 'dec-prev'); return true; }
      if (key === 'Enter') { act('approve'); return true; }
    }
    if (vm.view === 'batch') {
      if (key === 'ArrowDown' || key === 'j') { act('list-next'); return true; }
      if (key === 'ArrowUp' || key === 'k') { act('list-prev'); return true; }
    }
    if (key === 'b') { act('main'); return true; }
    if (['ArrowLeft', 'ArrowRight', 'h', 'l', 'j', 'k', 'ArrowDown', 'ArrowUp'].includes(key) && vm.strip.length) {
      const at = vm.strip.findIndex((x) => x.goal.id === st.selectedGoalId);
      const dir = ['ArrowLeft', 'h', 'k', 'ArrowUp'].includes(key) ? -1 : 1;
      const next = vm.strip[(at + dir + vm.strip.length) % vm.strip.length];
      e.preventDefault();
      act(`go:${next.goal.id}`);
      return true;
    }
    // Keys that drive hidden parts of the classic layout (list mode, dock, filters) do nothing here.
    if (['m', 'f', 's', 'g', 'p', 'Enter'].includes(key)) return true;
    return false;
  }

  // ------------------------------------------------------------ render
  function fitPage() {
    const r = frame.getBoundingClientRect?.();
    if (!r || !r.width) return;
    const w = Math.min(r.width, (r.height * 1600) / lastHeight);
    page.style.width = `${Math.floor(w)}px`;
    page.style.setProperty('--study-page-w', `${Math.floor(w)}px`);
  }

  /** The classic goal buttons (side session, pause/resume, new session, outputs, more) + attention and search. */
  function renderToolbar(vm, st) {
    const g = vm.goal;
    const btn = (label, icon, onClick, extra = {}) => h('button', { type: 'button', class: ['btn', 'btn-small', 'btn-icon', extra.cls ?? ''], title: label, 'aria-label': label, onClick, ...(extra.attrs ?? {}) }, svgIcon(icon, extra.size ?? 17));
    const n = vm.needCount;
    const items = [
      h('button', { type: 'button', class: ['study-chip', n ? 'is-hot' : ''], title: n ? 'Open the next goal that needs you' : 'Nothing needs you', onClick: () => act('attention') }, h('span', { class: 'study-chip-mark', 'aria-hidden': 'true' }), n ? `${n} need${n === 1 ? 's' : ''} you` : 'All clear'),
      h('button', { type: 'button', class: 'study-chip', title: 'Find a goal (Ctrl P)', onClick: () => act('index') }, svgIcon('search', 14), h('kbd', null, 'Ctrl P')),
      h('span', { class: 'study-toolbar-sep', 'aria-hidden': 'true' }),
    ];
    if (g) {
      const c = vm.control;
      items.push(btn('Attach a side Q&A session to this goal', 'add_comment', () => actions.openSpawnForGoal(g, vm.detail)));
      if (c.do === 'pause') items.push(btn('Pause (Space)', 'pause', () => act('pause'), { size: 16 }));
      else if (c.do === 'resume' || c.do === 'new-session') items.push(btn(c.do === 'resume' ? 'Resume (Space)' : 'Start a session (Space)', 'play', () => act(c.do), { size: 16 }));
      else if (c.do === 'noop') items.push(h('button', { type: 'button', class: 'btn btn-small is-busy', disabled: true, 'aria-busy': 'true' }, 'Resuming…'));
      else if (c.do === 'review') items.push(h('button', { type: 'button', class: 'btn btn-small btn-warn-soft', title: 'Open the decision (Space)', onClick: () => act('review') }, 'Decide'));
      else if (c.do === 'reopen') items.push(h('button', { type: 'button', class: 'btn btn-small', onClick: () => act('reopen') }, 'Reopen'));
      items.push(btn('New session (N)', 'new_session', () => actions.openOmnibar({ goalId: g.id }), { cls: 'btn-primary', size: 19 }));
    } else {
      items.push(btn('New goal or chat (Ctrl+K)', 'new_session', () => actions.openOmnibar(), { cls: 'btn-primary', size: 19 }));
    }
    items.push(btn('Toggle outputs (Ctrl+.)', 'outputs', () => actions.toggleRightPanel(), { attrs: { 'aria-expanded': String(Boolean(st.rightOpen)) }, cls: st.rightOpen ? 'is-active' : '' }));
    if (g) {
      const closed = vm.state === 'done';
      const pinned = (st.pins ?? []).map(Number).includes(Number(g.id));
      const item = (label, action, cls = '') => h('button', { type: 'button', role: 'menuitem', class: `flow-menu-item${cls ? ` ${cls}` : ''}`, onClick: () => { menuOpen = false; void actions.goalAction(action, g); render(); } }, label);
      items.push(h('div', { class: menuOpen ? 'flow-menu is-open' : 'flow-menu' },
        btn('More goal actions', 'more', () => { menuOpen = !menuOpen; render(); }, { size: 15, cls: 'flow-menu-trigger', attrs: { 'aria-haspopup': 'menu', 'aria-expanded': String(menuOpen) } }),
        h('div', { class: 'flow-menu-list', role: 'menu' },
          item(pinned ? 'Unpin' : 'Pin', 'pin'),
          !closed ? item(g.autopilot ? 'Autopilot off' : 'Autopilot on', 'autopilot') : null,
          !closed ? item('Mark done', 'done') : null,
          !closed ? h('div', { class: 'flow-menu-sep', role: 'separator' }) : null,
          !closed ? item('Drop goal', 'drop', 'is-danger') : null)));
    }
    mount(toolbar, h('div', { class: 'study-toolbar-row' }, ...items));
    toolbar.style.display = vm.view === 'index' ? 'none' : '';
  }

  function renderFoot(vm, st) {
    const tab = (view, d, disabled = false) => h('button', { type: 'button', class: vm.view === view || (view === 'map' && ['review', 'detail'].includes(vm.view)) ? 'on' : '', disabled, onClick: () => act(d) }, VIEWS_LABEL[view]);
    const guide = vm.view === 'index' ? 'Search across every project.'
      : vm.view === 'review' ? 'Choose an option, then confirm. Esc leaves it open for later.'
      : vm.view === 'batch' ? 'Select a row to inspect it.'
      : vm.view === 'detail' ? 'Esc returns to the map.'
      : isWaiting(vm.state) ? 'Open the highlighted branch to decide.'
      : 'Select a branch to inspect it. 1–9 switch goals.';
    mount(
      foot,
      h(
        'div',
        { class: 'study-foot-row' },
        h('b', null, 'RELIE'),
        tab('map', 'home'),
        tab('batch', 'main', !vm.goal),
        tab('index', 'index'),
        h('span', { class: 'study-guide' }, guide),
        st.error ? h('span', { class: 'study-err', title: String(st.error) }, '● error') : h('span', { class: st.connected ? 'study-live' : 'study-off' }, st.connected ? '● live' : '○ offline'),
        h('button', { type: 'button', onClick: () => actions.toggleCompact(), title: 'Switch between loop mountains and a compact step line' }, vm.compact ? 'Show mountains' : 'Compact loop'),
        h('button', { type: 'button', onClick: () => actions.toggleTheme(), title: 'Switch light / dark' }, st.theme === 'navy' ? 'Light' : 'Dark'),
        h('button', { type: 'button', onClick: () => actions.setLayout('classic'), title: 'Back to the classic three-column layout (Ctrl+Shift+L)' }, 'Classic layout'),
      ),
    );
  }

  function render(st = store.getState()) {
    const vm = model(st);
    lastVm = vm;
    const K = kitFor();
    const { svg, height } = renderFrame(K, vm);
    const prevFocus = doc?.activeElement?.closest?.('[data-do]')?.getAttribute?.('data-do');
    art.innerHTML = svg;
    if (prevFocus && art.contains(doc.activeElement) === false) {
      const el = [...art.querySelectorAll('[data-do]')].find((x) => x.getAttribute('data-do') === prevFocus);
      el?.focus?.({ preventScroll: true });
    }
    if (height !== lastHeight) { lastHeight = height; }
    fitPage();
    const entering = vm.view !== lastView;
    if (entering) {
      page.classList.remove('arrive');
      void page.offsetWidth;
      page.classList.add('arrive');
    }
    page.classList.toggle('is-index', vm.view === 'index');
    search.style.display = vm.view === 'index' ? '' : 'none';
    if (vm.view === 'index' && entering) {
      search.value = ui(st).query;
      setTimeout(() => search.focus?.(), 0);
    }
    lastView = vm.view;
    renderToolbar(vm, st);
    root.classList.toggle('drawer-open', Boolean(st.rightOpen));
    renderFoot(vm, st);
  }

  art.addEventListener?.('click', (e) => {
    const b = e.target?.closest?.('[data-do]');
    if (b) act(b.getAttribute('data-do'));
  });
  art.addEventListener?.('wheel', (e) => {
    if (lastVm?.view !== 'index' && lastVm?.view !== 'batch') return;
    e.preventDefault();
    if (lastVm.view === 'index') set({ cursor: clamp(lastVm.index.cursor + Math.sign(e.deltaY), 0, Math.max(0, lastVm.index.rows.length - 1)) });
    else act(e.deltaY > 0 ? 'list-next' : 'list-prev');
  }, { passive: false });

  // Text is fitted with canvas measurements: redraw once the DM fonts are really loaded.
  Promise.all(['400 18px "DM Sans"', '700 18px "DM Sans"', '400 14px "DM Mono"'].map((f) => doc?.fonts?.load?.(f)))
    .then(() => { kit = null; kitKey = ''; if (root.style.display !== 'none') render(); })
    .catch(() => {});

  let resizeTimer = null;
  win?.addEventListener?.('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (root.style.display !== 'none') render(); }, 120);
  });
  // Durations ("Running / 4m") age; refresh twice a minute while visible.
  const tick = setInterval(() => { if (root.style.display !== 'none' && !doc?.hidden) render(); }, 30_000);
  tick.unref?.();

  doc?.addEventListener?.('pointerdown', (e) => {
    if (menuOpen && !toolbar.contains(e.target)) { menuOpen = false; render(); }
  });

  return { root, drawer, render, handleKey, act, destroy: () => clearInterval(tick) };
}
