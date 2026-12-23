/**
 * The "study" cockpit: the Relie-Study design running on live relie-web data.
 * Owns the view state (`st.study`), builds the view-model (lib/study-model.mjs), draws one SVG
 * per render (views.mjs) and turns `data-do` clicks and keys into the app's existing actions.
 *
 * actions (from main.mjs): currentGoal, selectGoal, openSession, openOmnibar, goalAction, answer,
 * flowAction, openGateModalFor, openPlanForReview, openPauseReviewModalFor, openBatchModalFor,
 * isResuming, toast, setLayout, toggleTheme, toggleCompact, openSpawnForGoal, toggleRightPanel,
 * openConfigModalFor, toggleCollapsed. The outputs panel (classic `side-out`) is hosted in `drawer` by main.mjs.
 * Layout: goal panel (goals.mjs: goals, search, workspace controls) | toolbar (goal heading, Map/Chat/Batch,
 * goal actions) over the drawing or the inline chat. There is no bottom bar.
 */
import { h } from '../../lib/h.mjs';
import { reveal } from '../../lib/motion.mjs';
import { sessionTitle, svgIcon } from '../cockpit/shared.mjs';
import { renderApprovalCard } from '../approval-card.mjs';
import { createGoalRail } from './goals.mjs';
import { createChatPanel } from './chat-panel.mjs';
import { ensureLogoSprite, makeKit, readPalette, syncMotion } from './svg.mjs';
import { renderFrame, renderLoopBar, loopStopAnchor, LIST_PAGE, STAGES_PER_PAGE } from './views.mjs';
import { attentionGoals, decisions, goalMap, goalState, goalStateLabel, isResumePending, isWaiting, loopTrack, recentBranches } from '../../lib/study-model.mjs';

export const STUDY_DEFAULT = Object.freeze({ view: 'map', node: null, wave: null, phase: -1, choice: 0, decision: 0, list: 0 });
const VIEWS = [['map', 'Map', 'home', 'Esc'], ['chat', 'Chat', 'chat', ''], ['batch', 'Batch', 'batch-view', 'B']];
const viewOrder = (name) => VIEWS.findIndex(([key]) => key === (name === 'detail' ? 'chat' : name));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// A paused, blocked, or actively resuming loop hangs one capsule on its step in the loop bar.
const isLoopStop = (dec) => dec.kind === 'pause' || dec.kind === 'blocked' || dec.kind === 'resuming';
const isEditable = (el) => Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));

export function createStudyCockpit({ doc, win, store, actions }) {
  const art = h('div', { class: 'study-art' });
  // Keep the switch mounted across snapshots so its indicator can travel and focus stays put.
  const viewButtons = VIEWS.map(([, label, d, keys]) => h('button', {
    type: 'button', 'aria-keyshortcuts': keys || null, onClick: () => act(d),
  }, label));
  const views = h('div', { class: 'study-views', role: 'group', 'aria-label': 'View' }, viewButtons);
  const headings = h('div', { class: 'study-headings' });
  const controls = h('div', { class: 'study-controls' });
  const toolbar = h('div', { class: 'study-toolbar', role: 'toolbar', 'aria-label': 'Goal actions' },
    headings, h('div', { class: 'study-toolbar-row' }, views, controls));
  // Shown only once the canvas is moved or zoomed: an icon, plus the zoom level when it is not 100%.
  const zoomLabel = h('span', { class: 'study-recenter-zoom', 'aria-hidden': 'true' });
  const recenter = h('button', { type: 'button', class: 'study-recenter', hidden: true,
    title: 'Re-centre the canvas (0 or double-click)', 'aria-label': 'Re-centre the canvas', 'aria-keyshortcuts': '0',
    onClick: () => resetPan() }, svgIcon('recenter', 16), zoomLabel);
  const page = h('div', { class: 'study-page' }, art, recenter);
  const frame = h('div', { class: 'study-frame' }, page);
  const drawer = h('div', { class: 'study-drawer' });
  // "Needs you": the classic approval cards and quick decisions, as a column beside the canvas.
  const dock = h('aside', { class: 'study-dock', 'aria-label': 'Needs you', hidden: true });
  // Batch controls, plan review, gates, pause review and loop details open here (main.mjs `sheetModal`).
  const sheet = h('div', { class: 'study-sheet' });
  const main = h('div', { class: 'study-main' }, frame, dock, drawer, sheet);
  const rail = createGoalRail({ act, actions, doc });
  const composer = h('div', { class: 'study-compose' });
  // The loop range sits at the bottom of the workspace, under the canvas and the "Needs you" column.
  const loopBar = h('div', { class: 'study-loopbar', hidden: true });
  // The drawing and the resume capsule share one box, so the capsule's % position tracks the SVG scale.
  const loopDraw = h('div', { class: 'study-loopdraw' });
  const loopStage = h('div', { class: 'study-loopstage' }, loopDraw);
  const workspace = h('div', { class: 'study-workspace' }, toolbar, main, loopBar, composer);
  const root = h('div', { class: 'study-root' }, h('div', { class: 'study-shell' }, rail.root, workspace));
  const chat = createChatPanel({ doc, actions, act, drawer, resolveDecision });
  main.appendChild(chat.root);
  chat.root.hidden = true;
  let menuOpen = false;
  const syncSheet = () => {
    const had = root.classList.contains('has-sheet');
    const has = root.classList.toggle('has-sheet', sheet.childElementCount > 0);
    if (has) lastRoute = null;
    // The canvas was hidden behind the sheet; size it again now that it shows.
    if (had && !has && lastVm) queueMicrotask(() => render());
  };
  if (win?.MutationObserver) new win.MutationObserver(syncSheet).observe(sheet, { childList: true });
  let dockSig = null, dockFocus = null, dockCollapsed = false, dockKeys = '';

  let kit = null;
  let kitKey = '';
  let lastVm = null;
  let lastView = null;
  let lastRoute = null;
  let lastArt = null, lastLoop = null;
  let stageStart = 0;
  let lastHeight = 840;
  let lastBox = null;

  // ------------------------------------------------------------ pan & zoom (the drawing only; loop and goals stay put)
  const PAN_VIEWS = new Set(['map', 'detail']);
  let pan = { x: 0, y: 0, s: 1 };
  let panKey = null, drag = null, swallowClick = false;
  const canPan = () => !lastVm?.goalLoading && PAN_VIEWS.has(lastVm?.view);
  // Board units per screen px, and the board point under a screen point (the viewBox fills the canvas).
  const unit = () => {
    const svg = art.querySelector('svg');
    const w = svg?.getBoundingClientRect().width;
    return w ? (svg.viewBox?.baseVal?.width || 1600) / w : 1;
  };
  const boardPoint = (clientX, clientY) => {
    const svg = art.querySelector('svg');
    const r = svg?.getBoundingClientRect();
    if (!r) return null;
    const vb = svg.viewBox?.baseVal ?? { x: 0, y: 0 };
    const k = unit();
    return { x: vb.x + (clientX - r.left) * k, y: vb.y + (clientY - r.top) * k };
  };
  // Pan lives on the DOM only, never in the drawing's markup: a pan must not make the next snapshot
  // rebuild the whole SVG (that rebuild was the flicker after moving the canvas).
  function applyPan() {
    const p = PAN_VIEWS.has(lastVm?.view) ? pan : { x: 0, y: 0, s: 1 };
    art.querySelector('.study-pan')?.setAttribute('transform', `translate(${p.x} ${p.y}) scale(${p.s})`);
    recenter.hidden = p.x === 0 && p.y === 0 && p.s === 1;
    zoomLabel.textContent = Math.abs(p.s - 1) < 0.005 ? '' : Math.round(p.s * 100) + '%';
  }
  function resetPan() { pan = { x: 0, y: 0, s: 1 }; applyPan(); }
  art.addEventListener?.('pointerdown', (e) => {
    if (!canPan() || e.button !== 0) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, px: pan.x, py: pan.y, moved: false };
  });
  art.addEventListener?.('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 5) return;
      // Capture only once it is a drag, so a plain click still reaches the node under the pointer.
      drag.moved = true;
      art.setPointerCapture?.(e.pointerId);
      root.classList.add('is-panning');
    }
    const k = unit();
    pan = { ...pan, x: drag.px + dx * k, y: drag.py + dy * k };
    applyPan();
  });
  const endDrag = () => {
    if (drag?.moved) { swallowClick = true; setTimeout(() => { swallowClick = false; }, 0); }
    drag = null;
    root.classList.remove('is-panning');
  };
  art.addEventListener?.('pointerup', endDrag);
  art.addEventListener?.('pointercancel', endDrag);
  art.addEventListener?.('dblclick', (e) => { if (canPan() && !e.target?.closest?.('[data-do]')) resetPan(); });

  const ui = (st = store.getState()) => ({ ...STUDY_DEFAULT, ...(st.study ?? {}) });
  const set = (patch) => store.setState((p) => ({ study: { ...STUDY_DEFAULT, ...(p.study ?? {}), ...patch } }));
  const kitFor = () => {
    const P = readPalette(doc);
    const key = JSON.stringify(P);
    if (key !== kitKey) { kit = makeKit(P); kitKey = key; }
    return kit;
  };

  // ------------------------------------------------------------ view-model
  function loopControl(goal, state, decs, track, resuming = false) {
    if (!goal) return { do: 'new', label: 'New goal', icon: 'plus', title: 'Start a new goal (Ctrl K)' };
    if (state === 'done') return { do: 'reopen', label: 'Reopen goal', icon: 'reopen', tone: 'done' };
    if (resuming) return { do: 'noop', label: 'Resuming…', icon: 'busy', tone: 'running' };
    if (isWaiting(state)) return { do: 'review', label: decs.length ? 'Needs decision' : 'Loop waiting', icon: 'wait', tone: state, title: 'Open the decision (Space)' };
    const noun = track.kind === 'loop' ? 'loop' : 'goal';
    if (state === 'paused') return { do: 'resume', label: `Resume ${noun}`, icon: 'play', tone: 'paused', title: `Resume (Space)` };
    if (state === 'running') return { do: 'pause', label: `Pause ${noun}`, icon: 'pause', tone: 'running', title: `Pause (Space)` };
    return { do: 'new-session', label: 'Start session', icon: 'play', tone: 'queued', title: 'Start a session for this goal (Space)' };
  }

  function model(st) {
    const u = ui(st);
    const goal = actions.currentGoal() ?? null;
    const detail = goal && st.goalDetail?.goal?.id === goal.id ? st.goalDetail : null;
    const resuming = Boolean(goal && isResumePending(goal, { detail, resuming: actions.isResuming(goal.id) }));
    const args = { detail, approvals: st.approvals ?? [], sessions: st.sessions ?? [], resuming };
    const state = goal ? goalState(goal, args) : 'queued';
    const map = goalMap(goal, detail, { approvals: st.approvals ?? [] });
    const decs = goal ? decisions(goal, detail, args) : [];
    const track = loopTrack(goal, detail);
    if (lastVm?.goal?.id !== goal?.id || lastVm?.track.name !== track.name ||
        lastVm?.track.step !== track.step || stageStart >= track.stages.length) {
      stageStart = Math.floor(track.step / STAGES_PER_PAGE) * STAGES_PER_PAGE;
    }
    const need = attentionGoals({ goals: st.goals ?? [], approvals: st.approvals ?? [], sessions: st.sessions ?? [], detail, resuming: st.resuming });
    const mainB = map.mainBranch ? { ...map.mainBranch, kind: 'Main' } : null;
    const all = [mainB, ...map.branches, ...map.others].filter(Boolean);
    const findBranch = (key) => all.find((b) => b.key === key) ?? null;

    let view = u.view;
    // 'index' (the old all-goals view) may still sit in saved state: the goal panel replaced it.
    // 'review' (the old SVG decision lens) is now the "Needs you" column on the map.
    if (view === 'index' || view === 'review' || (view !== 'chat' && view !== 'map' && !goal)) view = 'map';
    const branch = view === 'detail' ? findBranch(u.node) : null;
    if (view === 'detail' && !branch) view = 'map';

    const phase = view === 'batch' && u.phase >= 0 && u.phase < track.stages.length ? u.phase : -1;
    const group = view === 'batch' && phase < 0 ? map.groups.find((b) => b.key === u.node) : null;
    const wave = group?.waves.find((w) => w.wave === u.wave);
    let listRows = wave?.rows ?? group?.children ?? recentBranches(all);
    if (phase >= 0) {
      const stage = track.stages[phase];
      const ss = new Set((stage.refs?.sessions ?? []).map(String));
      const bs = new Set((stage.refs?.batches ?? []).map(String));
      listRows = all.filter((b) => ss.has(String(b.sessionId)) || bs.has(String(b.batchId)));
    }
    const height = win?.innerHeight ?? 900;
    const compact = Boolean(st.studyCompact) || height < 700;
    // A stopped loop hangs its resume control from the step it stopped on; once answered/resumed,
    // it turns into an active "Agent operating…" capsule until the loop unpauses.
    let loopStop = decs.find(isLoopStop) ?? null;
    if (!loopStop && resuming && track.kind === 'loop') {
      const ra = detail?.loop?.state?.resumeAfter;
      const hasAnswer = Boolean((ra && typeof ra === 'object' && ra.sessionId) || goal?.attention?.kind === 'resuming' || detail?.pause?.resumeAfter);
      const sessionId = ra?.sessionId ?? goal?.attention?.sessionId ?? detail?.pause?.sessionId ?? null;
      loopStop = {
        kind: 'resuming',
        key: 'resuming',
        sessionId,
        hasAnswer,
        title: hasAnswer ? 'Agent operating…' : 'Resuming loop…',
        context: hasAnswer ? 'Processing your answer; the loop resumes when the reply finishes.' : 'Starting the next step…',
      };
    }
    const anchor = loopStop ? loopStopAnchor({ view, track, stageStart, state: loopStop.kind === 'resuming' ? 'running' : state, compact }) : null;
    return {
      loopStop, anchor, resuming, goalLoading: st.goalLoading,
      goal, detail, state, stateLabel: goal ? goalStateLabel(goal, state) : '', map, decisions: decs, track, stageStart, need, group, wave,
      needCount: need.length, selectedId: st.selectedGoalId, view, branch, phase, all, listRows, listOffset: u.list, findBranch,
      control: loopControl(goal, state, decs, track, resuming),
      compact,
      theme: st.theme, connected: st.connected, error: st.error,
    };
  }

  // ------------------------------------------------------------ actions
  async function resolveDecision(vm, dec, choiceId) {
    const goal = vm.goal;
    const backToMap = () => { if (vm.view !== 'chat') set({ view: 'map', choice: 0, decision: 0 }); };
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

  function act(d, session) {
    const st = store.getState();
    const vm = lastVm ?? model(st);
    const u = ui(st);
    const goal = vm.goal;
    let m;
    if (d === 'noop') return;
    if (main.inert && !/^(go:|open:|index$|find$|new$|new-session$)/.test(d)) return;
    if (st.omniOpen) store.setState({ omniOpen: false });
    // Moving somewhere else closes an open sheet (batch, gate, pause, loop).
    if (sheet.childElementCount && /^(home|chat|batch-view|main|go:|node:|group:|new-session|new$|index|find)/.test(d)) actions.closeSheet();
    if (d === 'loop' || d === 'attach-loop') return actions.openLoopSheet();
    if (d === 'stages-prev' || d === 'stages-next') {
      stageStart += d === 'stages-prev' ? -STAGES_PER_PAGE : STAGES_PER_PAGE;
      return render();
    }
    if ((m = /^stage(\d+)$/.exec(d))) return actions.openLoopSheet(Number(m[1]));
    if (d.startsWith('group:')) {
      const [, id, wave] = d.split(':');
      return set({ view: 'batch', node: 'b:' + id, wave: Number(wave) || null, phase: -1, list: 0 });
    }
    if (d === 'home') {
      if (vm.view === 'chat') actions.showGoalHash();
      return set({ view: 'map', phase: -1, choice: 0, list: 0 });
    }
    // The header's Batch button always opens the batch view, also from the chat.
    if (d === 'batch-view') {
      if (vm.view === 'chat') actions.showGoalHash();
      return set({ view: 'batch', node: null, phase: -1, list: 0 });
    }
    if (d === 'chat') {
      if (vm.view === 'chat') return chat.show('graph');
      const last = chat.recent.get(goal?.id);
      const b = vm.all.find((x) => last && x.sessionId === last) ??
        vm.all.find((x) => x.sessionId && isWaiting(x.state)) ??
        vm.all.find((x) => x.sessionId && x.state === 'running') ?? vm.all[0];
      return b ? act('node:' + b.key) : act('new-session');
    }
    if (vm.view === 'chat' && d === 'main') return chat.show('batch');
    if (d === 'index' || d === 'find') return rail.openSearch();
    if (d === 'new') return actions.openOmnibar({ type: 'goal' });
    if (d === 'new-session') return actions.openOmnibar(goal ? { goalId: goal.id } : { type: vm.view === 'chat' ? 'chat' : 'goal' });
    if (d === 'pause' || d === 'resume' || d === 'reopen') return void actions.goalAction(d, goal);
    if (d === 'review' && vm.view === 'chat' && vm.decisions.some((x) => x.sessionId === u.chatId)) return chat.revealDecision();
    if (d === 'attention') {
      // This goal first, then the next goal that needs you.
      if (goal && vm.decisions.length && !(vm.view === 'map' && dockFocus === 0)) return showDecision(vm, 0);
      const list = vm.need;
      if (!list.length) return actions.toast('Nothing needs you right now.');
      const at = list.findIndex((g) => g.id === goal?.id);
      const next = list[(at + 1) % list.length];
      if (next.id !== goal?.id) actions.selectGoal(next.id);
      dockFocus = 0;
      return set({ view: 'map', decision: 0, node: null, phase: -1, list: 0 });
    }
    if (d === 'review') {
      const at = vm.branch ? vm.decisions.findIndex((x) => x.branchKey === vm.branch.key) : -1;
      return showDecision(vm, Math.max(0, at));
    }
    if (d === 'main') return set({ view: 'batch', node: null, phase: -1, list: 0 });
    if (d.startsWith('node:')) {
      const key = d.slice(5);
      const b = vm.findBranch(key);
      if (b?.sessionId) return actions.openSession(b.sessionId);
      if (b?.state === 'queued') {
        actions.showGoalHash();
        return set({ view: 'chat', node: key, chatId: null });
      }
      const at = b && isWaiting(b.state) ? vm.decisions.findIndex((x) => x.branchKey === key) : -1;
      if (at >= 0) return showDecision(vm, at);
      return set({ view: 'detail', node: key });
    }
    if (d.startsWith('go:')) {
      const id = Number(d.slice(3));
      if (vm.view === 'chat') {
        const sessions = (st.sessions ?? []).filter((s) => s.goalId === id);
        const pick = sessions.find((s) => s.id === chat.recent.get(id)) ??
          sessions.find((s) => !s.parentId) ?? sessions[0];
        if (pick) return actions.openSession(pick.id);
      }
      if (id !== st.selectedGoalId) actions.selectGoal(id);
      else if (vm.view === 'chat') actions.showGoalHash();
      return set({ view: 'map', phase: -1, choice: 0, decision: 0, list: 0, node: null });
    }
    if (d === 'list-prev' || d === 'list-next') {
      const end = Math.floor(Math.max(0, vm.listRows.length - 1) / LIST_PAGE) * LIST_PAGE;
      return set({ list: clamp(u.list + (d === 'list-next' ? LIST_PAGE : -LIST_PAGE), 0, end) });
    }
    if (d.startsWith('open:')) return actions.openSession(d.slice(5), session);
    if (d.startsWith('stop:')) return void actions.flowAction({ type: 'session', id: d.slice(5) }, 'stop');
    if (d.startsWith('batch:')) {
      const batch = (vm.detail?.batches ?? []).find((b) => String(b.id) === d.slice(6));
      if (batch) actions.openBatchModalFor({ batch });
    }
  }

  // ------------------------------------------------------------ keyboard (returns true when handled)
  function handleKey(e) {
    const st = store.getState();
    if (st.omniOpen && e.key === 'Escape') {
      e.preventDefault();
      store.setState({ omniOpen: false });
      return true;
    }
    if (st.omniOpen || st.paletteOpen) return false;
    const vm = lastVm ?? model(st);
    const key = String(e.key ?? '');
    const lower = key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && lower === 'p' && !e.shiftKey) { e.preventDefault(); rail.toggleSearch(); return true; }
    if (e.target?.closest?.('.sg-menu, .sl-reader')) return true;
    if (rail.root.contains(e.target) && isEditable(e.target)) return false;
    // j/k always walk the left rail (goals or sessions) in every view, as in the classic layout.
    const railKeys = ['j', 'k'].includes(key) && !ctrl && !e.altKey;
    if (vm.view === 'chat' && !railKeys && chat.handleKey(e)) return true;
    if (key === ' ' && e.target?.closest?.('button')) return true;
    if (ctrl || e.altKey) return false;
    if (isEditable(e.target)) return false;
    if (key === 'Escape') {
      if (vm.view === 'map') return false;
      act('home');
      return true;
    }
    const focused = e.target?.closest?.('[data-do]');
    if ((key === 'Enter' || key === ' ') && focused && (art.contains(focused) || loopBar.contains(focused))) { e.preventDefault(); act(focused.getAttribute('data-do')); return true; }
    if (lower === 'n') { e.preventDefault(); act('new-session'); return true; }
    if (key === '/') { e.preventDefault(); act('index'); return true; }
    const strip = rail.visible;
    if (/^[1-9]$/.test(key)) { rail.openRow(strip[Number(key) - 1]); return true; }
    if (key === ' ') { e.preventDefault(); act(vm.control.do); return true; }
    if (vm.view === 'batch') {
      if (key === 'ArrowDown') { act('list-next'); return true; }
      if (key === 'ArrowUp') { act('list-prev'); return true; }
    }
    if (key === 'b') { act('main'); return true; }
    if (key === '0' && canPan()) { resetPan(); return true; }
    if (['ArrowLeft', 'ArrowRight', 'h', 'l', 'j', 'k', 'ArrowDown', 'ArrowUp'].includes(key) && strip.length) {
      const at = strip.findIndex((x) => x.session
        ? vm.view === 'chat' && x.session.id === st.study.chatId
        : x.goal.id === st.selectedGoalId);
      const dir = ['ArrowLeft', 'h', 'k', 'ArrowUp'].includes(key) ? -1 : 1;
      const next = at < 0 ? strip.at(dir < 0 ? -1 : 0) : strip[(at + dir + strip.length) % strip.length];
      e.preventDefault();
      rail.openRow(next);
      return true;
    }
    // Keys that drive hidden parts of the classic layout (list mode, dock, filters) do nothing here.
    if (['m', 'f', 's', 'g', 'p', 'Enter'].includes(key)) return true;
    return false;
  }

  // ------------------------------------------------------------ render
  /** Canvas size in px. The "Needs you" cards float over it and never change its layout. */
  function canvasBox() {
    const r = frame.getBoundingClientRect?.();
    return r?.width ? { w: r.width, h: r.height } : null;
  }

  /** Show the map with decision `i` highlighted in the "Needs you" column. */
  function showDecision(vm, i) {
    dockFocus = i;
    if (vm.view !== 'map') return set({ view: 'map', decision: i, node: null, phase: -1, list: 0 });
    dockSig = null;
    render();
  }

  // ------------------------------------------------------------ "Needs you" column
  const KIND_LABEL = { failed: 'Failed task', gate: 'Human gate', plan: 'Batch plan', pause: 'Loop paused', blocked: 'Goal blocked' };
  function quickCard(vm, dec) {
    const tone = dec.kind === 'failed' || dec.kind === 'blocked' ? 'is-blocked' : 'is-review';
    const buttons = dec.choices.map((c, i) => h('button', {
      type: 'button', class: ['btn', 'btn-small', i === 0 ? (dec.kind === 'failed' ? 'btn-danger' : 'btn-primary') : ''],
      title: c.desc, onClick: () => void resolveDecision(vm, dec, c.id),
    }, dec.primary?.[c.id] || c.title));
    return h('section', { class: ['study-dock-card', tone], dataset: { key: dec.key } },
      h('div', { class: 'study-dock-kicker' }, KIND_LABEL[dec.kind] ?? dec.kind),
      h('strong', { class: 'study-dock-title' }, dec.title),
      dec.context ? h('p', { class: 'study-dock-context' }, dec.context) : null,
      h('div', { class: 'study-dock-actions' }, buttons));
  }
  /**
   * A stopped loop (paused for a person, or blocked) is one pulsing resume capsule, not a card of raw
   * pause text. The full reason stays in the tooltip; the pause review it opens shows the questions
   * and resumes the loop.
   */
  function resumeCopy(vm, dec) {
    if (dec.kind === 'resuming') {
      return {
        tone: 'is-resuming',
        resuming: true,
        label: dec.hasAnswer ? 'Agent operating…' : 'Resuming loop…',
        hint: dec.hasAnswer ? 'processing your answer' : 'starting next step',
        reason: [dec.title, dec.context].filter(Boolean).join('\n'),
      };
    }
    const n = (dec.payload?.questions ?? []).length;
    const failed = dec.kind === 'blocked' || vm.state === 'blocked';
    return {
      tone: failed ? 'is-blocked' : 'is-review',
      resuming: false,
      label: n ? `Answer ${n} question${n === 1 ? '' : 's'}` : failed ? 'Loop stopped' : 'Needs your review',
      hint: n ? 'then resume' : failed ? 'review & resume' : 'resume',
      reason: [dec.title, dec.context].filter(Boolean).join('\n'),
    };
  }
  function resumePill(vm, dec) {
    const { tone, resuming, label, hint, reason } = resumeCopy(vm, dec);
    const openable = resuming && Boolean(dec.sessionId);
    return h('button', {
      type: 'button', class: ['study-resume', tone], dataset: { key: dec.key },
      disabled: resuming && !openable,
      'aria-busy': resuming ? 'true' : null,
      title: openable ? `${reason || label} · Click to open session` : (reason || label),
      'aria-label': `${label}, ${hint}`,
      onClick: () => (resuming ? (dec.sessionId && actions.openSession(dec.sessionId)) : actions.openPauseReviewModalFor(vm.goal, vm.detail)),
    },
    h('span', { class: 'study-resume-icon', 'aria-hidden': 'true' },
      resuming ? h('span', { class: 'study-resume-spinner' }) : svgIcon('play', 11)),
    h('span', { class: 'study-resume-text' }, h('strong', null, label), h('small', null, hint)));
  }

  /** The resume capsule hung from the stopped step's summit in the loop bar, joined by a tether. */
  let stopSig = null;
  function renderLoopStop(vm, stage) {
    const a = vm.anchor;
    const sig = a ? JSON.stringify([vm.goal?.id, vm.loopStop.key, vm.loopStop.kind, vm.loopStop.hasAnswer, vm.loopStop.sessionId, vm.loopStop.title, vm.loopStop.context, a, vm.state, vm.resuming]) : null;
    let el = stage.querySelector(':scope > .study-loopstop');
    if (sig === stopSig && (el || !a)) return;
    stopSig = sig;
    el?.remove();
    if (!a) return;
    const { tone } = resumeCopy(vm, vm.loopStop);
    el = h('div', {
      class: ['study-loopstop', tone],
      style: { left: `${(a.x / 1600) * 100}%`, top: `${((a.y - a.top) / a.height) * 100}%` },
    },
    resumePill(vm, vm.loopStop),
    h('span', { class: 'study-loopstop-tether', 'aria-hidden': 'true' }),
    h('span', { class: 'study-loopstop-dot', 'aria-hidden': 'true' }));
    stage.appendChild(el);
  }

  function renderDock(vm, st) {
    // Anchored on its loop step, a loop stop does not repeat in the column.
    const decs = vm.anchor ? vm.decisions.filter((x) => !isLoopStop(x)) : vm.decisions;
    vm = { ...vm, decisions: decs };
    const show = Boolean(vm.goal) && vm.decisions.length > 0 && vm.view !== 'chat' && !st.omniOpen;
    dock.hidden = !show;
    root.classList.toggle('has-dock', show);
    if (!show) { dockSig = null; return; }
    // Something new needs you, or a decision was asked for: open the cards again.
    const keys = vm.goal.id + ':' + vm.decisions.map((x) => x.key).join(',');
    if (keys !== dockKeys || dockFocus != null) dockCollapsed = false;
    dockKeys = keys;
    dock.classList.toggle('is-collapsed', dockCollapsed);
    const sig = JSON.stringify([vm.goal.id, vm.decisions.map((x) => [x.key, x.title, x.context]), dockFocus, dockCollapsed]);
    if (sig === dockSig) return;
    dockSig = sig;
    const sessions = st.sessions ?? [];
    // Only a loop stop: no "Needs you" header or card, just the resume pill.
    const slim = vm.decisions.every(isLoopStop);
    dock.classList.toggle('is-slim', slim);
    if (slim) dockCollapsed = false;
    const cards = vm.decisions.map((dec) => {
      if (isLoopStop(dec)) return resumePill(vm, dec);
      if (dec.kind !== 'approval') return quickCard(vm, dec);
      const a = dec.payload;
      const owner = sessions.find((x) => x.id === a.sessionId);
      // The real approval card from the classic layout: Allow / Allow for session / Deny, open the session.
      const card = renderApprovalCard(h, a, {
        className: 'study-dock-approval',
        sessionLabel: owner ? sessionTitle(owner, { goal: vm.goal }) : String(a.sessionId ?? '').slice(0, 13),
        onAnswer: (ap, allow, always) => void actions.answer(ap, allow, always),
        onOpen: a.sessionId ? () => actions.openSession(a.sessionId) : undefined,
      });
      card.dataset.key = dec.key;
      return card;
    });
    dock.classList.toggle('is-collapsed', dockCollapsed);
    if (slim) {
      dock.replaceChildren(h('div', { class: 'study-dock-list' }, cards));
      if (dockFocus != null) { dockFocus = null; cards[0]?.focus?.({ preventScroll: true }); }
      return;
    }
    dock.replaceChildren(
      h('button', { type: 'button', class: 'study-dock-head', 'aria-expanded': String(!dockCollapsed),
        title: dockCollapsed ? 'Show what needs you' : 'Collapse to see the canvas',
        onClick: () => { dockCollapsed = !dockCollapsed; dockSig = null; render(); } },
        h('span', null, 'Needs you'), h('span', { class: 'study-dock-count' }, String(cards.length).padStart(2, '0'), dockCollapsed ? '  +' : '  −')),
      h('div', { class: 'study-dock-list' }, cards));
    if (dockFocus != null) {
      const el = cards[clamp(dockFocus, 0, cards.length - 1)];
      dockFocus = null;
      el?.classList.add('is-focused');
      el?.scrollIntoView?.({ block: 'nearest' });
      el?.querySelector?.('button')?.focus?.({ preventScroll: true });
    }
  }

  /** View switch, attention chip and the classic goal buttons (side session, pause/resume, new session, outputs, more). */
  function renderToolbar(vm, st) {
    const g = vm.goal;
    const standalone = !g && vm.view === 'chat';
    const btn = (label, icon, onClick, extra = {}) => h('button', { type: 'button', class: ['btn', 'btn-small', 'btn-icon', extra.cls ?? ''], title: label, 'aria-label': label, onClick, ...(extra.attrs ?? {}) }, svgIcon(icon, extra.size ?? 17));
    const n = vm.needCount;
    const current = st.omniOpen ? null : ['review', 'detail'].includes(vm.view) ? 'map' : vm.view;
    viewButtons.forEach((button, i) => {
      const [view] = VIEWS[i];
      button.classList.toggle('on', current === view);
      button.setAttribute('aria-pressed', String(current === view));
      button.disabled = view !== 'map' && (!g || vm.goalLoading);
    });
    const items = [
      h('span', { class: 'study-toolbar-sep', 'aria-hidden': 'true' }),
      h('button', { type: 'button', class: ['study-chip', n ? 'is-hot' : ''], title: n ? 'Open the next goal that needs you' : 'Nothing needs you', onClick: () => act('attention') }, h('span', { class: 'study-chip-mark', 'aria-hidden': 'true' }), n ? `${n} need${n === 1 ? 's' : ''} you` : 'All clear'),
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
    } else if (standalone) {
      items.push(btn('New session without a goal (N)', 'new_session', () => act('new-session'), { cls: 'btn-primary', size: 19 }));
    } else {
      items.push(btn('New goal (Ctrl+K) · quick chat (Ctrl+J)', 'new_session', () => actions.openOmnibar(), { cls: 'btn-primary', size: 19 }));
    }
    if (!standalone) items.push(btn('Toggle outputs (Ctrl+.)', 'outputs', () => actions.toggleRightPanel(), { attrs: { 'aria-expanded': String(Boolean(st.rightOpen)) }, cls: st.rightOpen ? 'is-active' : '' }));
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
    const label = g ? [g.project, 'Goal #' + g.id, vm.view === 'map' && g.autopilot && 'Autopilot'].filter(Boolean).join('  /  ') : 'Relie';
    const latest = vm.view === 'map' && vm.map.latest;
    const origin = latest && (latest.kind === 'Batch' ? 'Batch #' + latest.batchId :
      latest === vm.map.mainBranch ? 'Main session' : 'Session');
    const jump = latest && h('button', { type: 'button', class: 'study-latest',
      title: [origin, latest.name, new Date(latest.activityAt).toLocaleString()].join(' · '),
      onClick: () => act(latest.kind === 'Batch' ? 'group:' + latest.batchId : 'node:' + latest.key) },
      h('small', null, 'Latest activity  /  ' + latest.age),
      h('strong', null, origin + ' · ' + latest.name));
    headings.replaceChildren(...[jump,
      h('button', { type: 'button', class: 'study-heading', title: st.leftMode === 'sessions' ? 'Find a session (Ctrl P)' : 'Find a goal (Ctrl P)', onClick: () => act('find') },
        h('small', null, label), h('strong', null, g?.title || (standalone ? 'Standalone session' : 'Choose a goal'))),
    ].filter(Boolean));
    controls.replaceChildren(...items);
  }

  // Only navigation changes this key. Detail fetches, timers and streamed output
  // redraw the contents in place, even while an entrance is in progress.
  function transitionTo(vm, st) {
    if (st.omniOpen || sheet.childElementCount) {
      lastRoute = null;
      return;
    }
    const previous = lastRoute;
    const { view, selectedId } = vm;
    const u = ui(st);
    const item = view === 'chat' ? u.chatId ?? u.node : view === 'map' ? null : u.node;
    lastRoute = { view, selectedId, item, drawer: st.rightOpen };
    const sameView = previous?.view === view;
    const sameGoal = previous?.selectedId === selectedId;
    if (sameView && sameGoal && previous.item === item) {
      if (previous.drawer && !st.rightOpen) reveal(view === 'chat' ? chat.nav : page, { x: -6, opacity: .75, duration: 180 });
      return;
    }
    if (sameView && view === 'chat') return;
    if (sameView && view === 'map') {
      // Stagger each component neatly from the center outward so the new goal settles in cleanly.
      reveal(headings, { y: 6, duration: 220 });
      const core = art.querySelector('#session_core');
      if (core) {
        reveal(core, { scale: 0.96, duration: 240, delay: 20 });
        reveal(art.querySelector('#session_links'), { duration: 240, delay: 55 });
        reveal(art.querySelector('#session_targets'), { y: 8, duration: 260, delay: 80 });
      } else {
        reveal(page, { y: 6, duration: 240, delay: 20 });
      }
      if (!loopBar.hidden) reveal(loopStage, { y: 8, duration: 260, delay: 110 });
      if (!dock.hidden) reveal(dock, { x: 8, duration: 240, delay: 130 });
      return;
    }
    if (sameView && view === 'batch') {
      reveal(headings, { y: 6, duration: 220 });
      reveal(page, { y: 8, duration: 240, delay: 35 });
      if (!loopBar.hidden) reveal(loopStage, { y: 8, duration: 240, delay: 75 });
      return;
    }
    const surface = view === 'chat' ? chat.root : page;
    const x = !previous || sameView ? 0 : viewOrder(view) > viewOrder(previous.view) ? 10 : -10;
    reveal(surface, { x, y: x ? 0 : 6, duration: 230 });
    if (view === 'map') {
      if (!loopBar.hidden) reveal(loopStage, { y: 6, duration: 230, delay: 60 });
      if (!dock.hidden) reveal(dock, { x: 6, duration: 230, delay: 80 });
    }
  }

  function render(st = store.getState()) {
    const vm = model(st);
    lastVm = vm;
    const K = kitFor();
    rail.render(st, K, { compact: vm.compact, onMap: vm.view === 'map' });
    root.classList.toggle('is-composing', Boolean(st.omniOpen));
    // The selected row updates immediately. Leave the previous complete workspace
    // visible but non-interactive until the heading, branches and loop can swap together.
    const pending = Boolean(vm.goalLoading && vm.view !== 'chat');
    workspace.setAttribute('aria-busy', String(pending));
    main.inert = toolbar.inert = loopBar.inert = pending;
    toolbar.hidden = Boolean(st.omniOpen);
    if (pending) return;
    root.classList.toggle('on-map', vm.view === 'map');
    const inChat = vm.view === 'chat';
    if (!inChat && lastView === 'chat') chat.suspend();
    root.classList.toggle('is-chat', inChat);
    chat.root.hidden = !inChat;
    renderToolbar(vm, st);
    renderDock(vm, st);
    syncSheet();
    root.classList.toggle('drawer-open', Boolean(st.rightOpen));
    if (inChat) {
      // The two maps share SVG gradient IDs. Only one set may exist in the document.
      if (lastView !== 'chat') art.replaceChildren();
      lastArt = lastLoop = null;
      loopBar.hidden = true;
      loopBar.replaceChildren();
      lastView = 'chat';
      chat.render(vm, st, K);
      transitionTo(vm, st);
      return;
    }
    if (lastView === 'chat') {
      main.appendChild(drawer);
    }
    const key = vm.view === 'map' || !PAN_VIEWS.has(vm.view) ? vm.view + ':' + st.selectedGoalId : 'inner:' + st.selectedGoalId;
    if (key !== panKey) { panKey = key; pan = { x: 0, y: 0, s: 1 }; }
    root.classList.toggle('can-pan', canPan());
    const prevFocus = doc?.activeElement?.closest?.('[data-do]')?.getAttribute?.('data-do');
    // The loop bar first: showing or hiding it changes the canvas height, which the drawing is sized to.
    const loopSvg = renderLoopBar(K, vm);
    loopBar.hidden = !loopSvg;
    if (loopStage.parentNode !== loopBar) loopBar.replaceChildren(loopStage);
    if (loopSvg !== lastLoop) {
      loopDraw.innerHTML = lastLoop = loopSvg;
    }
    renderLoopStop(loopSvg ? vm : { ...vm, anchor: null }, loopStage);
    const box = canvasBox();
    lastBox = box ? box.w + 'x' + box.h : null;
    const { svg, height } = renderFrame(K, { ...vm, pan: null }, box);
    if (svg !== lastArt) {
      art.innerHTML = lastArt = svg;
    }
    applyPan();
    // Closing a sheet or composer can restart CSS animations even when the markup is identical.
    syncMotion(art);
    syncMotion(loopBar);
    if (prevFocus && art.contains(doc.activeElement) === false && loopBar.contains(doc.activeElement) === false) {
      const el = [...art.querySelectorAll('[data-do]'), ...loopBar.querySelectorAll('[data-do]')].find((x) => x.getAttribute('data-do') === prevFocus);
      el?.focus?.({ preventScroll: true });
    }
    if (height !== lastHeight) { lastHeight = height; }
    transitionTo(vm, st);
    lastView = vm.view;
  }

  art.addEventListener?.('click', (e) => {
    if (swallowClick) return;
    const b = e.target?.closest?.('[data-do]');
    if (b) act(b.getAttribute('data-do'));
  });
  loopBar.addEventListener?.('click', (e) => {
    const b = e.target?.closest?.('[data-do]');
    if (b) act(b.getAttribute('data-do'));
  });
  art.addEventListener?.('wheel', (e) => {
    if (lastVm?.view === 'batch') {
      e.preventDefault();
      act(e.deltaY > 0 ? 'list-next' : 'list-prev');
      return;
    }
    if (!canPan()) return;
    e.preventDefault();
    // Lines / pages → px, so every device moves the same distance.
    const step = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? (canvasBox()?.h ?? 800) : 1;
    const dx = e.deltaX * step, dy = e.deltaY * step;
    // A two-finger touchpad swipe is a wheel event too: it pans, as in any map or design tool.
    // Pinch (reported with ctrlKey) and Ctrl/⌘ + wheel zoom around the pointer.
    if (!e.ctrlKey && !e.metaKey) {
      const k = unit();
      pan = { ...pan, x: pan.x - dx * k, y: pan.y - dy * k };
      return applyPan();
    }
    const p = boardPoint(e.clientX, e.clientY);
    if (!p) return;
    const px = p.x, py = p.y;
    const s = clamp(pan.s * Math.exp(-clamp(dy, -60, 60) * 0.01), 0.5, 2.5);
    pan = { s, x: px - (px - pan.x) * (s / pan.s), y: py - (py - pan.y) * (s / pan.s) };
    applyPan();
  }, { passive: false });

  // Text is fitted with canvas measurements: redraw once the DM fonts are really loaded.
  Promise.all(['400 18px "DM Sans"', '700 18px "DM Sans"', '400 14px "DM Mono"'].map((f) => doc?.fonts?.load?.(f)))
    .then(() => { kit = null; kitKey = ''; if (root.style.display !== 'none') render(); })
    .catch(() => {});

  // Redraw the logo from the page's own copy once it is in (see ensureLogoSprite).
  ensureLogoSprite(doc).then((ok) => {
    if (!ok) return;
    lastArt = null;
    chat.refreshArt?.();
    if (root.style.display !== 'none') render();
  });

  let resizeTimer = null;
  win?.addEventListener?.('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (root.style.display !== 'none') render(); }, 120);
  });
  // The canvas also changes size without a window resize (drawer, sheet, loop bar, compact mode).
  // Redraw on the next frame only when the measured size really changed, so the drawing never sits
  // at a stale scale until some later snapshot "zooms" it.
  let sizeFrame = 0;
  const Observer = win?.ResizeObserver;
  if (Observer) new Observer(() => {
    if (sizeFrame) return;
    sizeFrame = (win.requestAnimationFrame ?? setTimeout)(() => {
      sizeFrame = 0;
      const box = canvasBox();
      if (!box || root.style.display === 'none' || lastVm?.view === 'chat') return;
      if (box.w + 'x' + box.h !== lastBox) render();
    });
  }).observe(frame);
  // Durations ("Running / 4m") age; refresh twice a minute while visible.
  const tick = setInterval(() => { if (root.style.display !== 'none' && !doc?.hidden) render(); }, 30_000);
  tick.unref?.();

  doc?.addEventListener?.('pointerdown', (e) => {
    if (menuOpen && !toolbar.contains(e.target)) { menuOpen = false; render(); }
  });

  const suspend = () => { chat.suspend(); };
  return { root, drawer, composer, sheet, render, handleKey, act, suspend, destroy: () => { suspend(); clearInterval(tick); } };
}
