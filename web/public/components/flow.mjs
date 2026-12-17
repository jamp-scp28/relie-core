/**
 * React Flow orchestration pipeline view.
 * Uses vendored UMD globals (`React`, `ReactDOM`, `ReactFlow`) so relie-web needs no build step.
 * The default view keeps work grouped beneath its actual parent.
 */



export const KIND_STYLES = {
  orchestrator: {
    border: '#8B5CF6',
    glow: '0 0 24px -6px rgba(139,92,246,0.45)',
    iconBg: 'rgba(139,92,246,0.15)',
    iconColor: '#D0BCFF',
    icon: 'memory',
    badgeBg: 'rgba(16,185,129,0.15)',
    badgeText: '#10B981',
  },
  batch_approved: {
    border: '#10B981',
    glow: '0 0 22px -6px rgba(16,185,129,0.42)',
    iconBg: 'rgba(16,185,129,0.15)',
    iconColor: '#10B981',
    icon: 'layers',
    badgeBg: 'rgba(16,185,129,0.15)',
    badgeText: '#10B981',
  },
  batch_approval: {
    border: '#F59E0B',
    glow: '0 0 22px -6px rgba(245,158,11,0.42)',
    iconBg: 'rgba(245,158,11,0.15)',
    iconColor: '#F59E0B',
    icon: 'verified_user',
    badgeBg: 'rgba(245,158,11,0.2)',
    badgeText: '#F59E0B',
  },
  batch_done: {
    border: '#22D3EE',
    glow: '0 0 22px -6px rgba(34,211,238,0.4)',
    iconBg: 'rgba(34,211,238,0.14)',
    iconColor: '#22D3EE',
    icon: 'check_circle',
    badgeBg: 'rgba(34,211,238,0.16)',
    badgeText: '#67E8F9',
  },
  session_done: {
    border: '#10B981',
    glow: 'none',
    iconBg: 'rgba(16,185,129,0.15)',
    iconColor: '#10B981',
    icon: 'check_circle',
    badgeBg: 'rgba(16,185,129,0.15)',
    badgeText: '#10B981',
  },
  session_running: {
    border: '#3B82F6',
    glow: '0 0 22px -8px rgba(59,130,246,0.42)',
    iconBg: 'rgba(59,130,246,0.15)',
    iconColor: '#4D8EFF',
    icon: 'smart_toy',
    badgeBg: 'rgba(59,130,246,0.2)',
    badgeText: '#81AAFF',
  },
  session_pending: {
    border: 'var(--color-line, #1F2A3D)',
    glow: 'none',
    iconBg: 'rgba(100,116,139,0.16)',
    iconColor: '#94A3B8',
    icon: 'hourglass_top',
    badgeBg: 'rgba(100,116,139,0.18)',
    badgeText: '#94A3B8',
    accent: '#64748B',
  },
  independent: {
    border: '#3B82F6',
    glow: '0 0 22px -6px rgba(59,130,246,0.42)',
    iconBg: 'rgba(59,130,246,0.15)',
    iconColor: '#4D8EFF',
    icon: 'bolt',
    badgeBg: 'rgba(59,130,246,0.2)',
    badgeText: '#81AAFF',
  },
  side_session: {
    border: 'rgba(139,92,246,0.7)',
    dashed: true,
    glow: 'none',
    iconBg: 'rgba(139,92,246,0.15)',
    iconColor: '#D0BCFF',
    icon: 'forum',
    badgeBg: 'rgba(139,92,246,0.15)',
    badgeText: '#D0BCFF',
    accent: '#8B5CF6',
  },
  group: {
    border: '#3B82F6',
    dashed: true,
    glow: 'none',
    iconBg: 'rgba(59,130,246,0.15)',
    iconColor: '#4D8EFF',
    icon: 'bolt',
    badgeBg: 'rgba(59,130,246,0.18)',
    badgeText: '#81AAFF',
  },
};

export const EDGE_STYLES = {
  batch_approved: { stroke: '#10B981', strokeWidth: 1.5, animated: false },
  approved: { stroke: '#10B981', strokeWidth: 1.5, animated: false },
  done: { stroke: '#10B981', strokeWidth: 1.5, animated: false },
  batch: { stroke: '#10B981', strokeWidth: 1.5, animated: false },
  batch_done: { stroke: '#22D3EE', strokeWidth: 1.5, animated: false },
  batch_approval: { stroke: '#F59E0B', strokeWidth: 1.5, animated: true },
  needs_approval: { stroke: '#F59E0B', strokeWidth: 1.5, animated: true },
  approval: { stroke: '#F59E0B', strokeWidth: 1.5, animated: true },
  independent: { stroke: '#3B82F6', strokeWidth: 1.5, animated: true },
  running: { stroke: '#3B82F6', strokeWidth: 1.5, animated: true },
  active: { stroke: '#3B82F6', strokeWidth: 1.5, animated: true },
  gated: { stroke: '#64748B', strokeWidth: 1.5, strokeDasharray: '4 4', animated: false },
  pending: { stroke: '#64748B', strokeWidth: 1.5, strokeDasharray: '4 4', animated: false },
  side_session: { stroke: '#8B5CF6', strokeWidth: 1.5, strokeDasharray: '4 3', animated: false },
  side: { stroke: '#8B5CF6', strokeWidth: 1.5, strokeDasharray: '4 3', animated: false },
  failed: { stroke: '#F87171', strokeWidth: 1.5, animated: false },
  error: { stroke: '#F87171', strokeWidth: 1.5, animated: false },
  default: { stroke: '#64748B', strokeWidth: 1.5, animated: false },
};

function getRuntime() {
  const React = globalThis.React ?? globalThis.window?.React;
  const ReactDOM = globalThis.ReactDOM ?? globalThis.window?.ReactDOM;
  const rawRF = globalThis.ReactFlow ?? globalThis.window?.ReactFlow;
  const ReactFlow = rawRF?.ReactFlow ?? rawRF?.default ?? rawRF;
  return { React, ReactDOM, rawRF, ReactFlow };
}

const actionContextCache = new WeakMap();
function getActionContext(React) {
  let ctx = actionContextCache.get(React);
  if (!ctx) {
    ctx = React.createContext(null);
    actionContextCache.set(React, ctx);
  }
  return ctx;
}

const ICON_PATHS = {
  memory: [
    ['rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }],
    ['rect', { x: 9, y: 9, width: 6, height: 6 }],
    ['path', { d: 'M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4' }],
  ],
  layers: [
    ['polygon', { points: '12 2 2 7 12 12 22 7 12 2' }],
    ['polyline', { points: '2 12 12 17 22 12' }],
    ['polyline', { points: '2 17 12 22 22 17' }],
  ],
  verified_user: [
    ['path', { d: 'M12 2l7 4v6c0 5-3.5 9-7 10-3.5-1-7-5-7-10V6l7-4z' }],
    ['polyline', { points: '9 12 11 14 15 10' }],
  ],
  check_circle: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['polyline', { points: '8.5 12.5 11 15 15.5 9.5' }],
  ],
  smart_toy: [
    ['rect', { x: 4, y: 7, width: 16, height: 12, rx: 3 }],
    ['path', { d: 'M12 3v4M9 12h.01M15 12h.01M9 16h6' }],
  ],
  hourglass_top: [
    ['path', { d: 'M6 3h12M6 21h12M7 3v4l5 5 5-5V3M7 21v-4l5-5 5 5v4' }],
  ],
  bolt: [
    ['polygon', { points: '13 2 4 14 11 14 10 22 20 10 13 10 13 2' }],
  ],
  forum: [
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z' }],
  ],
  open_in_full: [
    ['polyline', { points: '15 3 21 3 21 9' }],
    ['polyline', { points: '9 21 3 21 3 15' }],
    ['line', { x1: 21, y1: 3, x2: 14, y2: 10 }],
    ['line', { x1: 3, y1: 21, x2: 10, y2: 14 }],
  ],
};

function renderIcon(e, name, size = 15) {
  const shapes = ICON_PATHS[name] || ICON_PATHS.smart_toy;
  return e(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    shapes.map(([tag, attrs], idx) => e(tag, { key: idx, ...attrs })),
  );
}

export function normalizeNodes(nodes = []) {
  return (Array.isArray(nodes) ? nodes : []).map((node) => ({
    ...node,
    type: node?.type ?? 'orchestratorNode',
    data: node?.data ?? {},
  }));
}

/**
 * Content signature of a node/edge list. React Flow 11 hides a node (`visibility: hidden`) until its
 * width is measured, so replacing the node state with fresh objects on every update made every card
 * blink. Callers rebuild the state only when this signature changes.
 */
export function flowGraphSignature(items) {
  try {
    return JSON.stringify(items ?? []);
  } catch {
    return null; // unserialisable data: treat as always changed
  }
}

/**
 * Next node state for a changed graph: the new content, but with each surviving node keeping what
 * React Flow measured or the user did to it (width, height, selection, and a dragged position while
 * the layout itself did not move that node). `reset` (Auto layout) takes the laid-out positions.
 *
 * @param {Array<object>} prev current React Flow node state
 * @param {Array<object>} next normalized nodes for the new graph
 * @param {{ prevRaw?: Map<string, {x:number,y:number}>, reset?: boolean }} [opts] `prevRaw`: laid-out positions of the previous graph
 */
export function mergeFlowNodes(prev, next, { prevRaw = new Map(), reset = false } = {}) {
  const current = new Map((Array.isArray(prev) ? prev : []).map((n) => [n.id, n]));
  return (Array.isArray(next) ? next : []).map((node) => {
    const old = current.get(node.id);
    if (!old) return node;
    const merged = { ...node };
    if (old.width != null) merged.width = old.width;
    if (old.height != null) merged.height = old.height;
    if (old.selected !== undefined) merged.selected = old.selected;
    if (!reset && old.position) {
      const before = prevRaw.get(node.id);
      const layoutMoved = !before || before.x !== node.position?.x || before.y !== node.position?.y;
      if (!layoutMoved) merged.position = old.position;
    }
    return merged;
  });
}

/** Edge-label chip text colour: the edge colour, except neutral grey edges get the muted ink. */
function labelInk(stroke) {
  return !stroke || stroke === '#64748B' ? 'var(--color-muted, #94A3B8)' : stroke;
}

export function styleEdge(edge, MarkerType) {
  const kind = edge?.kind ?? edge?.data?.kind ?? null;
  const preset = (kind && EDGE_STYLES[kind]) || EDGE_STYLES.default;
  const { animated: presetAnimated, ...presetStyle } = preset;
  const style = {
    ...presetStyle,
    ...(edge?.style ?? {}),
  };
  const stroke = style.stroke || '#64748B';
  // Connectors end on the target card's port dot, so they carry no arrowhead.
  const { markerEnd: _markerEnd, ...rest } = edge ?? {};
  void MarkerType;
  return {
    type: 'smoothstep',
    pathOptions: { borderRadius: 10 },
    ...rest,
    animated: edge?.animated ?? presetAnimated ?? false,
    style,
    labelStyle: { fill: labelInk(stroke), ...(edge?.labelStyle ?? {}) },
    labelShowBg: true,
    labelBgPadding: [7, 3],
    labelBgBorderRadius: 4,
  };
}

export function normalizeEdges(edges = [], MarkerType) {
  return (Array.isArray(edges) ? edges : []).map((edge) => styleEdge(edge, MarkerType));
}


function nodeTone(data) {
  if (/Failed|Blocked|Error/i.test(data.badge)) return 'danger';
  if (/Needs You|Approve Batch/i.test(data.badge)) return 'apricot';
  if (data.kind?.startsWith('batch') || data.kind==='side_session') return 'violet-text';
  if (data.kind==='session_done') return 'emerald';
  if (data.kind==='session_pending') return 'muted';
  return 'azure-container';
}

// Keep the actual parent links. Each branch owns the height of its descendants.
function constellation(nodes,edges) {
  const children = new Map(nodes.map(n=>[n.id,[]]));
  for (const edge of edges) children.get(edge.source)?.push(edge.target);
  const originals = new Map(nodes.map(n=>[n.id,n]));
  const heights = new Map();
  function measure(id) {
    if (heights.has(id)) return heights.get(id);
    heights.set(id,96);
    const kids = children.get(id) || [];
    const node = originals.get(id);
    const min = id==='main'?268:['plan','batch'].includes(node?.data.ref?.type)?194:96;
    const height = Math.max(min,kids.reduce((sum,k)=>sum+measure(k),0));
    heights.set(id,height);
    return height;
  }
  measure('main');
  const points = new Map();
  const sides = new Map();
  function place(id,x,y,side=1) {
    if(points.has(id)) return;
    points.set(id,{x,y});
    sides.set(id,side);
    const kids = children.get(id)||[];
    const branches = id==='main' && kids.length>3 ? [kids.filter((_,i)=>i%2===0),kids.filter((_,i)=>i%2)] : [kids];
    branches.forEach((group,index)=>{
      const direction = index===1?-1:side;
      let top = y-group.reduce((sum,k)=>sum+measure(k),0)/2;
      for(const key of group) {
        const height = measure(key);
        place(key,x+direction*(id==='main'?320:340),top+height/2,direction);
        top+=height;
      }
    });
  }
  place('main',0,0);
  // A single shallow batch fans out around the center. Other graphs use
  // the subtree layout so deeper branches retain their actual parent links.
  const batches = nodes.filter(n=>['batch','plan'].includes(n.data.ref?.type));
  const batchId = batches[0]?.id;
  const radial = batches.length===1 && children.get('main')?.includes(batchId) &&
    nodes.length<=10 && edges.every(e=>e.source==='main'||e.source===batchId);
  if (radial) {
    points.set('main',{x:0,y:61});
    points.set(batchId,{x:0,y:-119});
    const leaves = [...children.get(batchId),...children.get('main').filter(id=>id!==batchId)];
    const split = Math.ceil(leaves.length/2);
    [leaves.slice(0,split),leaves.slice(split)].forEach((group,i)=>{
      const side = i===0?-1:1;
      group.forEach((id,j)=>{
        const offset = j-(group.length-1)/2;
        points.set(id,{x:side*(415-Math.abs(offset)*54+(group.length===2?27:0)),y:offset*(group.length===4?94:125)});
        sides.set(id,side);
      });
    });
  }
  const mapped = nodes.map(node=>{
    const p = points.get(node.id);
    if(!p) return node;
    const main = node.id==='main';
    const batch = ['batch','plan'].includes(node.data.ref?.type);
    const width = main?210:batch?240:252;
    const height = main?214:batch?101:76;
    return {...node,position:{x:p.x-width/2,y:p.y-height/2},
      ariaLabel: (main?'Main session · ':'')+node.data.title+' · '+node.data.badge};
  });
  const byId = new Map(mapped.map(n=>[n.id,n]));
  return {nodes:mapped,edges:edges.map(edge=>{
    const target = byId.get(edge.target);
    if (!target) return edge;
    const tone = nodeTone(target.data);
    const vertical = radial && edge.target===batchId;
    const right = sides.get(edge.target)!==-1;
    const running = edge.animated || target.data.batchStatus==='running' && target.data.ref?.type==='batch';
    return {...edge,type:'default',label:undefined,animated:!!running,
      sourceHandle:vertical?'out-top':right?'out-r':'out-l',targetHandle:vertical?'in-bottom':right?'in-l':'in-r',
      pathOptions:{curvature:.45},
      style:{stroke:'var(--color-'+tone+')',strokeWidth:2,opacity:running?1:.72,
        ...(tone==='muted'?{strokeDasharray:'3 6'}:{})}};
  })};
}

function sessionSignal(e) {
  return e('img', { className: 'nucleus', src: './icons/logo.svg', alt: '', draggable: false });
}

export function OrchestratorNode({ id, data = {}, yPos }) {
  const { React, rawRF } = getRuntime();
  const e = React.createElement;
  const { Handle, Position } = rawRF;
  const ctxAction = React.useContext(getActionContext(React));
  const onAction = data.onAction ?? ctxAction;
  const main = id==='main';
  const kind = data.kind;
  const type = data.ref?.type;
  const batch = type==='batch'||type==='plan';
  const toggle = batch && data.actions?.find(a=>a.id==='toggle');
  const actions = (data.actions||[]).filter(a=>a!==toggle && a.id!=='new_session');
  const task = id.startsWith('task-') || id.startsWith('plan-');
  const label = kind==='gate'?'Human gate':kind==='side_session'?'Side session':
    data.loopStep?'Loop · '+data.loopStep:kind==='group'?'More sessions':
    task ? (data.wave?'Wave '+data.wave+' · ':'')+(type==='session'?'Session':'Task'):'Independent';
  const badge = data.badge==='100% ✓'?'Done':data.badge;
  const port = (type,side,key)=>e(Handle,{type,position:side,id:key,key,
    style:{opacity:0,...(main ? {top:side===Position.Top?'13%':'38%',left:side===Position.Left?'22%':side===Position.Right?'78%':'50%'} : {})},isConnectable:false});
  const title = [data.title,data.subtitle,data.model,data.badge,data.loopStep].filter(Boolean).join(' · ');
  const icon = kind==='gate'?'verified_user':kind==='side_session'?'forum':!task?'bolt':KIND_STYLES[kind]?.icon;
  const category = main?'core':batch?'cluster':kind==='gate'?'checkpoint':task?'worker':'standalone';
  return e('div',{className:category+(yPos>45?' lower':''),'data-node-id':id,'data-node-kind':kind,
    title:main?(type==='goal'?'Start a session':'Chat with '+data.title):title,
    ...(main ? {role:'button',tabIndex:0,'aria-label':type==='goal'?'Start session':'Chat with '+data.title,
      onKeyDown:ev=>{
        if(ev.target!==ev.currentTarget || !['Enter',' '].includes(ev.key)) return;
        ev.preventDefault();
        ev.stopPropagation();
        onAction(data.ref,'open');
      }} : {}),
    style:{'--tone':'var(--color-'+nodeTone(data)+')'}},[
      port('source',Position.Left,'out-l'),port('source',Position.Right,'out-r'),
      port('target',Position.Left,'in-l'),port('target',Position.Right,'in-r'),
      port('source',Position.Top,'out-top'),port('target',Position.Bottom,'in-bottom'),
      main ? e('div',{key:'signal',className:'session-hub'},sessionSignal(e),
        e('small',null,type==='goal'?'Start session':'Main session'),
        e('strong',null,data.title),
        e('span',null,type==='goal'?'Create a chat':data.model,renderIcon(e,'forum',14)))
      : batch ? e('div',{key:'batch',className:'batch-body'},
          e('div',{className:'batch-heading'},renderIcon(e,'layers',22),
            type==='plan'?'Batch plan':'Batch #'+data.ref.id,
            e('span',null,type==='plan'?'Review':data.batchStatus||badge)),
          e('strong',null,data.title),
          e('div',{className:'batch-detail'},data.subtitle,data.waves?' · '+data.waves+' waves':''),
          e('div',{className:'batch-bar'},e('i',{style:{width:(data.progress||0)+'%'}})),
          toggle ? e('button',{className:'fold nodrag nopan',onClick:ev=>{
            ev.stopPropagation();onAction(toggle.ref,'toggle');
          }},toggle.ref.expanded?'Collapse −':'Expand +') : null)
      : e('div',{key:'info',className:'node-body'},
          e('i',null,renderIcon(e,icon,18)),
          e('div',null,e('div',{className:'node-line'},e('small',null,label),e('span',null,badge)),e('strong',null,data.title))),
      actions.length > 0
        ? e(
            'div',
            { key: 'actions', className: 'flow-node-actions' },
            actions.map((rawAct, idx) => {
              const act = typeof rawAct === 'string' ? { id: rawAct, label: rawAct } : (rawAct ?? {});
              const actionId = act.id ?? act.action ?? act.key ?? act.label;
              const actionRef = act.ref !== undefined ? act.ref : (data?.ref !== undefined ? data.ref : id);
              const label = act.label ?? act.title ?? act.name ?? String(actionId ?? 'Action');
              const tone = act.tone ?? act.variant ?? '';
              return e(
                'button',
                {
                  key: actionId ?? idx,
                  type: 'button',
                  disabled: Boolean(act.disabled),
                  className: `flow-node-action nodrag nopan${tone ? ` is-${tone}` : ''}`,
                  'data-action-id': actionId != null ? String(actionId) : undefined,
                  onClick: (ev) => {
                    ev.stopPropagation();
                    if (act.disabled) return;
                    onAction?.(actionRef, actionId);
                  },
                },
                label,
              );
            }),
          )
        : null,
    ],
  );
}

/** Non-interactive row label pinned to the left edge of a graph tier ("L2 • Batches"). */
export function TierLabelNode({ data = {} }) {
  const { React } = getRuntime();
  const e = React.createElement;
  return e('div', { className: 'flow-tier-label', 'data-tone': data.tone || 'slate' }, [
    e('span', { key: 'dot', className: 'flow-tier-dot', 'aria-hidden': 'true' }),
    e('span', { key: 'txt' }, data.label ?? ''),
  ]);
}

export const TIER_LABEL_TYPE = 'tierLabel';
const TIER_LABEL_GAP = 150;
const BATCH_KINDS = new Set(['batch_approved', 'batch_done', 'batch_approval', 'gate']);
const SESSION_KINDS = new Set(['session_done', 'session_running', 'session_pending', 'independent', 'group']);

/**
 * One label node per graph row: L1 is the root, then each row is named by what it holds
 * (batches/gates first, then batch sub-agents, sessions, side Q&A). Pure: positions come from
 * the laid-out nodes, so the labels follow the auto layout rather than manual drags.
 */
export function tierLabelNodes(nodes = []) {
  const list = (Array.isArray(nodes) ? nodes : []).filter((n) => n && n.type !== TIER_LABEL_TYPE && n.position);
  if (list.length < 2) return [];
  const rows = new Map();
  let minX = Infinity;
  for (const n of list) {
    const y = Number(n.position.y) || 0;
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y).push(n);
    minX = Math.min(minX, Number(n.position.x) || 0);
  }
  const ys = [...rows.keys()].sort((a, b) => a - b);
  return ys.map((y, i) => {
    const row = rows.get(y);
    const kinds = new Set(row.map((n) => (n.data?.kind === 'gate' ? 'gate' : n.data?.kind)));
    let name = 'Sessions';
    let tone = 'blue';
    if (i === 0 && kinds.has('orchestrator')) {
      name = 'Root';
      tone = 'violet';
    } else if ([...kinds].some((k) => BATCH_KINDS.has(k))) {
      name = 'Batches';
      tone = 'amber';
    } else if (row.some((n) => /^(task-|plan-.*-task-)/.test(String(n.id)))) {
      name = 'Sub-agents';
      tone = 'emerald';
    } else if (![...kinds].some((k) => SESSION_KINDS.has(k)) && kinds.has('side_session')) {
      name = 'Side Q&A';
      tone = 'violet';
    }
    return {
      id: `tier-label-${i + 1}`,
      type: TIER_LABEL_TYPE,
      position: { x: minX - TIER_LABEL_GAP, y: y + 18 },
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      data: { label: `L${i + 1} • ${name}`, tone },
    };
  });
}

const MINIMAP_COLORS = {
  orchestrator: '#8B5CF6',
  batch_approved: '#10B981',
  batch_done: '#22D3EE',
  batch_approval: '#F59E0B',
  gate: '#F59E0B',
  session_done: 'rgba(16,185,129,0.8)',
  session_running: '#3B82F6',
  independent: '#3B82F6',
  group: 'rgba(59,130,246,0.7)',
  session_pending: 'rgba(100,116,139,0.55)',
  side_session: 'rgba(139,92,246,0.75)',
};

function minimapColor(node) {
  if (node?.type === TIER_LABEL_TYPE) return 'transparent';
  return MINIMAP_COLORS[node?.data?.kind] ?? 'rgba(100,116,139,0.55)';
}

/** Fit the whole graph, but never blow a small one past 100%. */
const FIT_OPTIONS = { padding: 0.08, maxZoom: 1.14 };

const NODE_TYPES = { orchestratorNode: OrchestratorNode, relie: OrchestratorNode, [TIER_LABEL_TYPE]: TierLabelNode };

function createFlowApp({ React, rawRF, ReactFlow }) {
  const e = React.createElement;
  const { useState, useCallback, useEffect, useMemo, useRef } = React;
  const { Background, Controls, MiniMap, Panel, useViewport, useStore, useReactFlow, MarkerType, useNodesState, useEdgesState } = rawRF;
  const ActionContext = getActionContext(React);

  /**
   * `<1|0>|<card ids>` for the nodes React Flow currently holds: 1 once every node is measured.
   * Tier labels are left out so the ids line up with the graph's own node signature.
   */
  const measuredSelector = (state) => {
    let all = true;
    const ids = [];
    try {
      state?.nodeInternals?.forEach?.((n) => {
        if (!n?.width || !n?.height) all = false;
        if (n?.type !== TIER_LABEL_TYPE) ids.push(n.id);
      });
    } catch {
      return '0|';
    }
    return `${all && ids.length ? 1 : 0}|${ids.join('|')}`;
  };

  /**
   * Fits the viewport once React Flow holds and has measured exactly this node set. Fitting
   * earlier sees zero-size cards (or the previous goal's) and lands on the wrong zoom and offset.
   */
  function AutoFit({ sig }) {
    const snapshot = useStore ? useStore(measuredSelector) : '0|';
    const rf = useReactFlow ? useReactFlow() : null;
    const dimensions = useStore(state=>state.width+'x'+state.height);
    const lastRef = useRef('');
    useEffect(() => {
      const cut = String(snapshot).indexOf('|');
      const ready = snapshot.slice(0, cut) === '1';
      if (!sig || !ready || snapshot.slice(cut + 1) !== sig || lastRef.current === sig+dimensions) return;
      lastRef.current = sig+dimensions;
      try {
        rf?.fitView?.(FIT_OPTIONS);
      } catch {
        // ignore in headless/mock environments
      }
    }, [snapshot, sig, rf, dimensions]);
    return null;
  }

  /** "MINIMAP • N NODES  100%" card; lives inside ReactFlow so it can read the zoom level. */
  function MinimapCard({ count }) {
    let zoom = 1;
    try {
      zoom = useViewport?.()?.zoom ?? 1;
    } catch {
      zoom = 1;
    }
    return e(Panel, { position: 'bottom-right', className: 'flow-minimap-card' }, [
      e('div', { key: 'head', className: 'flow-minimap-head' }, [
        e('span', { key: 'l' }, `Minimap • ${count} node${count === 1 ? '' : 's'}`),
        e('span', { key: 'z', className: 'flow-minimap-zoom' }, `${Math.round(zoom * 100)}%`),
      ]),
      MiniMap
        ? e(MiniMap, {
            key: 'map',
            className: 'flow-minimap',
            nodeColor: minimapColor,
            nodeStrokeWidth: 0,
            nodeBorderRadius: 6,
            maskColor: 'rgba(11,18,32,0.55)',
            pannable: true,
            zoomable: true,
            ariaLabel: 'Pipeline minimap',
          })
        : null,
    ]);
  }

  return function FlowApp({ nodes: sourceNodes, edges: sourceEdges, onNodeClick, onAction, resetKey = 0 }) {
    const {nodes:rawNodes,edges:rawEdges}=useMemo(()=>constellation(sourceNodes,sourceEdges),[sourceNodes,sourceEdges]);
    const initialNodes = useMemo(() => normalizeNodes(rawNodes), []);
    const initialEdges = useMemo(() => normalizeEdges(rawEdges, MarkerType), []);
    const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
    const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);
    const [expanded, setExpanded] = useState(false);

    const onNodeClickRef = useRef(onNodeClick);
    onNodeClickRef.current = onNodeClick;

    const onActionRef = useRef(onAction);
    onActionRef.current = onAction;


    const stableAction = useCallback((ref, id) => {
      onActionRef.current?.(ref, id);
    }, []);

    const handleNodeClick = useCallback((ev, node) => {
      if (node?.type === TIER_LABEL_TYPE) return;
      onNodeClickRef.current?.(ev, node);
    }, []);

    const displayNodes = nodes;
    const cardCount = nodes.length;
    const nodeSig = useMemo(() => normalizeNodes(rawNodes).map((n) => n.id).join('|'), [rawNodes]);

    // Only rebuild React Flow's state when the graph content (or an explicit layout reset) changed;
    // an identical graph must not replace the nodes, or every card is re-measured and flickers.
    const nodesSig = useMemo(() => flowGraphSignature(normalizeNodes(rawNodes)), [rawNodes]);
    const edgesSig = useMemo(() => flowGraphSignature(rawEdges), [rawEdges]);
    const appliedNodesSig = useRef(nodesSig);
    const appliedEdgesSig = useRef(edgesSig);
    const appliedResetKey = useRef(resetKey);
    const laidOutPositions = useRef(null);
    if (laidOutPositions.current === null) {
      laidOutPositions.current = new Map(
        initialNodes.map((n) => [n.id, { x: n.position?.x, y: n.position?.y }]),
      );
    }

    useEffect(() => {
      const reset = resetKey !== appliedResetKey.current;
      appliedResetKey.current = resetKey;
      if (!reset && nodesSig !== null && nodesSig === appliedNodesSig.current) return;
      appliedNodesSig.current = nodesSig;
      const next = normalizeNodes(rawNodes);
      const prevRaw = laidOutPositions.current;
      laidOutPositions.current = new Map(next.map((n) => [n.id, { x: n.position?.x, y: n.position?.y }]));
      setNodes((prev) => mergeFlowNodes(prev, next, { prevRaw, reset }));
    }, [nodesSig, resetKey, rawNodes, setNodes]);

    useEffect(() => {
      if (edgesSig !== null && edgesSig === appliedEdgesSig.current) return;
      appliedEdgesSig.current = edgesSig;
      setEdges(normalizeEdges(rawEdges, MarkerType));
    }, [edgesSig, rawEdges, setEdges]);

    useEffect(() => {
      if (!expanded) return undefined;
      const win = globalThis.window ?? globalThis.document;
      if (!win?.addEventListener) return undefined;
      const onKeyDown = (ev) => {
        if (ev.key === 'Escape') {
          ev.stopPropagation?.();
          setExpanded(false);
        }
      };
      win.addEventListener('keydown', onKeyDown, true);
      return () => win.removeEventListener('keydown', onKeyDown, true);
    }, [expanded]);

    const onNodesChangeSafe = useCallback(
      (changes) => onNodesChange((changes ?? []).filter((c) => !String(c?.id ?? '').startsWith('tier-label-'))),
      [onNodesChange],
    );

    const renderGraph = (isExpanded) =>
      e(
        'div',
        {
          className: `flow-canvas${isExpanded ? ' is-expanded' : ''}`,
        },
        [
          isExpanded
            ? null
            : e(
                'button',
                {
                  key: 'expand',
                  type: 'button',
                  className: 'flow-expand-btn',
                  'data-flow-expand': 'true',
                  onClick: () => setExpanded(true),
                },
                [
                  renderIcon(e, 'open_in_full', 13),
                  e('span', { key: 't' }, 'Expand Diagram'),
                ],
              ),
          e(
            ReactFlow,
            {
              key: isExpanded ? 'rf-expanded' : 'rf-inline',
              nodes: displayNodes,
              edges,
              onInit: (inst) => {
                try {
                  inst?.fitView?.(FIT_OPTIONS);
                } catch {
                  // ignore
                }
              },
              onNodesChange: onNodesChangeSafe,
              onEdgesChange,
              onNodeClick: handleNodeClick,
              nodeTypes: NODE_TYPES,
              fitView: true,
              fitViewOptions: FIT_OPTIONS,
              minZoom: 0.55,
              maxZoom: 1.6,
              proOptions: { hideAttribution: true },
            },
            [
              e(Background, { key: 'bg', variant: 'dots', gap: 20, size: 1, color: 'var(--flow-dot, rgba(148,163,184,0.18))' }),
              e(Controls, { key: 'ctrl', showInteractive: false, position: 'bottom-left' }),
              Panel && isExpanded && cardCount>11 ? e(MinimapCard, { key: 'minimap', count: cardCount }) : null,
              e(AutoFit, { sig: nodeSig, key: 'autofit-'+resetKey }),
            ],
          ),
        ],
      );

    return e(
      ActionContext.Provider,
      { value: stableAction },
      e('div', { className: 'flow-root' }, [
        renderGraph(false),
        expanded
          ? e(
              'div',
              {
                key: 'exp-modal',
                className: 'flow-expanded-backdrop',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': 'Orchestration Pipeline — Full Graph',
                'data-flow-expanded': 'true',
                onClick: () => setExpanded(false),
              },
              e(
                'div',
                {
                  className: 'flow-expanded-modal',
                  onClick: (ev) => ev.stopPropagation(),
                },
                [
                  e('div', { key: 'eh', className: 'flow-expanded-header' }, [
                    e('h3', { key: 'et', className: 'flow-expanded-title' }, 'Orchestration Pipeline — Full Graph'),
                    e(
                      'button',
                      {
                        key: 'ec',
                        type: 'button',
                        className: 'flow-expanded-close',
                        'data-flow-close': 'true',
                        onClick: () => setExpanded(false),
                      },
                      'Close',
                    ),
                  ]),
                  renderGraph(true),
                ],
              ),
            )
          : null,
      ]),
    );
  };
}

/**
 * Mounts an interactive React Flow pipeline inside `host`.
 * @param {HTMLElement} host
 * @param {{ nodes?: any[], edges?: any[], onNodeClick?: Function, onAction?: (ref: any, id: any) => void }} [opts]
 * @returns {{ update: (next?: object) => void, destroy: () => void }}
 */
export function mountFlow(host, { nodes = [], edges = [], onNodeClick, onAction, resetKey = 0 } = {}) {
  if (!host) {
    throw new TypeError('mountFlow requires a host element');
  }

  const runtime = getRuntime();
  const { React, ReactDOM, ReactFlow } = runtime;
  if (!React || !ReactDOM || !ReactFlow) {
    throw new Error('React, ReactDOM, and ReactFlow globals are required to mount flow');
  }

  const FlowApp = createFlowApp(runtime);
  let state = { nodes, edges, onNodeClick, onAction, resetKey };
  let destroyed = false;

  const root = typeof ReactDOM.createRoot === 'function' ? ReactDOM.createRoot(host) : null;

  const commit = () => {
    const element = React.createElement(FlowApp, state);
    const render = () => {
      if (root) root.render(element);
      else ReactDOM.render(element, host);
    };
    if (typeof ReactDOM.flushSync === 'function') {
      ReactDOM.flushSync(render);
    } else {
      render();
    }
  };

  commit();

  return {
    update(next = {}) {
      if (destroyed) return;
      state = {
        ...state,
        ...(next && typeof next === 'object' ? next : {}),
      };
      commit();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      const unmount = () => {
        if (root) root.unmount();
        else if (typeof ReactDOM.unmountComponentAtNode === 'function') {
          ReactDOM.unmountComponentAtNode(host);
        }
      };
      if (typeof ReactDOM.flushSync === 'function') {
        ReactDOM.flushSync(unmount);
      } else {
        unmount();
      }
    },
  };
}
