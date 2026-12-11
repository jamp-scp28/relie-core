/**
 * React Flow orchestration pipeline view.
 * Uses vendored UMD globals (`React`, `ReactDOM`, `ReactFlow`) so relie-web needs no build step.
 * Cards are sized by tier (root / batch / session), rows get left-edge level labels, and the
 * canvas carries zoom controls bottom-left and a minimap card bottom-right.
 */

import { nodeSize, NODE_WIDTHS } from '../lib/flow-graph.mjs';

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

const ACTION_LABEL_OPEN = 'Open';

export function OrchestratorNode({ id, data = {} }) {
  const { React, rawRF } = getRuntime();
  const e = React.createElement;
  const { Handle, Position } = rawRF;
  const ActionContext = getActionContext(React);
  const ctxAction = React.useContext(ActionContext);
  const onAction = data?.onAction ?? ctxAction;

  const styleKind = data?.kind === 'gate' ? 'batch_approval' : data?.kind;
  const st = KIND_STYLES[styleKind] || KIND_STYLES.session_running;
  const accent = st.accent || st.border;
  const size = nodeSize(styleKind);
  const iconName = data?.icon || st.icon;
  const actions = Array.isArray(data?.actions) ? data.actions : [];
  const hasProgress = typeof data?.progress === 'number' && Number.isFinite(data.progress);
  const pct = hasProgress ? Math.max(0, Math.min(100, data.progress)) : 0;
  const iconSize = size === 'lg' ? 20 : size === 'md' ? 17 : 15;

  const port = (key, type, position, extra = {}) =>
    e(Handle, {
      key,
      type,
      position,
      className: `flow-node-handle${extra.id ? ' is-side' : ''}`,
      style: { borderColor: accent },
      ...extra,
    });

  return e(
    'div',
    {
      className: `flow-node is-${size}`,
      'data-node-id': id,
      'data-node-kind': styleKind || 'session_running',
      style: {
        background: 'var(--color-sheet, #111A2B)',
        border: `${size === 'lg' ? 2 : 1}px ${st.dashed ? 'dashed' : 'solid'} ${st.border}`,
        boxShadow: st.glow,
        width: `${NODE_WIDTHS[size]}px`,
        '--flow-accent': accent,
      },
    },
    [
      port('t-top', 'target', Position.Top),
      port('t-left', 'target', Position.Left, { id: 'left' }),
      e('div', { key: 'row', className: 'flow-node-row' }, [
        e(
          'div',
          {
            key: 'ico',
            className: 'flow-node-icon',
            'data-icon': iconName,
            style: {
              background: `var(--flow-icon-bg, ${st.iconBg})`,
              color: `var(--flow-icon-color, ${st.iconColor})`,
            },
          },
          renderIcon(e, iconName, iconSize),
        ),
        e('div', { key: 'txt', className: 'flow-node-text' }, [
          e('span', { key: 'title', className: 'flow-node-title', title: data?.title ?? '' }, data?.title ?? ''),
          e('span', { key: 'sub', className: 'flow-node-subtitle', title: data?.subtitle ?? '' }, data?.subtitle ?? ''),
        ]),
      ]),
      e('div', { key: 'foot', className: 'flow-node-footer' }, [
        data?.badge
          ? e(
              'span',
              {
                key: 'badge',
                className: 'flow-node-badge',
                style: {
                  background: `var(--flow-badge-bg, ${st.badgeBg})`,
                  color: `var(--flow-badge-text, ${st.badgeText})`,
                },
              },
              data.badge,
            )
          : e('span', { key: 'badge-gap' }),
        data?.hint
          ? e('span', { key: 'hint', className: 'flow-node-hint' }, data.hint)
          : e('span', { key: 'open', className: 'flow-node-open', 'aria-hidden': 'true' }, ACTION_LABEL_OPEN),
      ]),
      hasProgress
        ? e(
            'div',
            { key: 'bar-wrap', className: 'flow-node-progress' },
            e('div', {
              className: 'flow-node-progress-bar',
              style: { width: `${pct}%`, height: '100%', background: accent },
            }),
          )
        : null,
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
      port('s-bot', 'source', Position.Bottom),
      port('s-right', 'source', Position.Right, { id: 'right' }),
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
const FIT_OPTIONS = { padding: 0.14, maxZoom: 1 };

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
    const lastRef = useRef('');
    useEffect(() => {
      const cut = String(snapshot).indexOf('|');
      const ready = snapshot.slice(0, cut) === '1';
      if (!sig || !ready || snapshot.slice(cut + 1) !== sig || lastRef.current === sig) return;
      lastRef.current = sig;
      try {
        rf?.fitView?.(FIT_OPTIONS);
      } catch {
        // ignore in headless/mock environments
      }
    }, [snapshot, sig, rf]);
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

  return function FlowApp({ nodes: rawNodes, edges: rawEdges, onNodeClick, onAction, resetKey = 0 }) {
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

    // Row labels follow the laid-out positions, not manual drags.
    const labelNodes = useMemo(() => tierLabelNodes(normalizeNodes(rawNodes)), [rawNodes]);
    const displayNodes = useMemo(() => (labelNodes.length ? [...nodes, ...labelNodes] : nodes), [nodes, labelNodes]);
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
              minZoom: 0.35,
              maxZoom: 1.6,
              proOptions: { hideAttribution: true },
            },
            [
              e(Background, { key: 'bg', variant: 'dots', gap: 20, size: 1, color: 'var(--flow-dot, rgba(148,163,184,0.18))' }),
              e(Controls, { key: 'ctrl', showInteractive: false, position: 'bottom-left' }),
              Panel ? e(MinimapCard, { key: 'minimap', count: cardCount }) : null,
              e(AutoFit, { key: 'autofit', sig: nodeSig }),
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
