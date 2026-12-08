/**
 * React Flow orchestration pipeline view ported from Aether reference.
 * Uses vendored UMD globals (`React`, `ReactDOM`, `ReactFlow`) so relie-web needs no build step.
 */

export const KIND_STYLES = {
  orchestrator: {
    border: '#8B5CF6',
    glow: '0 0 0 1px rgba(139,92,246,0.35), 0 0 18px -4px rgba(139,92,246,0.35)',
    iconBg: 'rgba(139,92,246,0.16)',
    iconColor: '#D0BCFF',
    icon: 'memory',
    badgeBg: 'rgba(16,185,129,0.14)',
    badgeText: '#10B981',
  },
  batch_approved: {
    border: '#06B6D4',
    glow: '0 0 0 1px rgba(6,182,212,0.32), 0 0 16px -4px rgba(6,182,212,0.28)',
    iconBg: 'rgba(6,182,212,0.16)',
    iconColor: '#22D3EE',
    icon: 'layers',
    badgeBg: 'rgba(6,182,212,0.16)',
    badgeText: '#22D3EE',
  },
  batch_approval: {
    border: '#F59E0B',
    glow: '0 0 0 1px rgba(245,158,11,0.28)',
    iconBg: 'rgba(245,158,11,0.14)',
    iconColor: '#F59E0B',
    icon: 'verified_user',
    badgeBg: 'rgba(245,158,11,0.16)',
    badgeText: '#F59E0B',
  },
  session_done: {
    border: '#10B981',
    glow: 'none',
    iconBg: 'rgba(16,185,129,0.14)',
    iconColor: '#10B981',
    icon: 'check_circle',
    badgeBg: 'rgba(16,185,129,0.14)',
    badgeText: '#10B981',
  },
  session_running: {
    border: '#3B82F6',
    glow: '0 0 0 1px rgba(59,130,246,0.25)',
    iconBg: 'rgba(59,130,246,0.15)',
    iconColor: '#4D8EFF',
    icon: 'smart_toy',
    badgeBg: 'rgba(59,130,246,0.15)',
    badgeText: '#81AAFF',
  },
  session_pending: {
    border: '#64748B',
    glow: 'none',
    iconBg: 'rgba(100,116,139,0.16)',
    iconColor: '#94A3B8',
    icon: 'hourglass_top',
    badgeBg: 'rgba(100,116,139,0.18)',
    badgeText: '#94A3B8',
  },
  independent: {
    border: '#3B82F6',
    glow: '0 0 0 1px rgba(59,130,246,0.25)',
    iconBg: 'rgba(59,130,246,0.15)',
    iconColor: '#4D8EFF',
    icon: 'bolt',
    badgeBg: 'rgba(59,130,246,0.15)',
    badgeText: '#81AAFF',
  },
  side_session: {
    border: '#8B5CF6',
    dashed: true,
    glow: 'none',
    iconBg: 'rgba(139,92,246,0.14)',
    iconColor: '#D0BCFF',
    icon: 'forum',
    badgeBg: 'rgba(139,92,246,0.16)',
    badgeText: '#D0BCFF',
  },
  group: {
    border: '#64748B',
    dashed: true,
    glow: 'none',
    iconBg: 'rgba(100,116,139,0.16)',
    iconColor: '#94A3B8',
    icon: 'layers',
    badgeBg: 'rgba(100,116,139,0.18)',
    badgeText: '#CBD5E1',
  },
};

export const EDGE_STYLES = {
  batch_approved: { stroke: '#06B6D4', strokeWidth: 1.5, animated: false },
  approved: { stroke: '#10B981', strokeWidth: 1.5, animated: false },
  done: { stroke: '#10B981', strokeWidth: 1.5, animated: false },
  batch: { stroke: '#06B6D4', strokeWidth: 1.5, animated: false },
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

export function styleEdge(edge, MarkerType) {
  const kind = edge?.kind ?? edge?.data?.kind ?? null;
  const preset = (kind && EDGE_STYLES[kind]) || EDGE_STYLES.default;
  const { animated: presetAnimated, ...presetStyle } = preset;
  const style = {
    ...presetStyle,
    ...(edge?.style ?? {}),
  };
  const stroke = style.stroke || '#64748B';
  const arrowClosed = MarkerType?.ArrowClosed ?? 'arrowclosed';
  const markerEnd = edge?.markerEnd ?? { type: arrowClosed, color: stroke };
  return {
    type: 'smoothstep',
    ...edge,
    animated: edge?.animated ?? presetAnimated ?? false,
    style,
    markerEnd,
  };
}

export function normalizeEdges(edges = [], MarkerType) {
  return (Array.isArray(edges) ? edges : []).map((edge) => styleEdge(edge, MarkerType));
}

export function OrchestratorNode({ id, data = {} }) {
  const { React, rawRF } = getRuntime();
  const e = React.createElement;
  const { Handle, Position } = rawRF;
  const ActionContext = getActionContext(React);
  const ctxAction = React.useContext(ActionContext);
  const onAction = data?.onAction ?? ctxAction;

  const styleKind = data?.kind === 'gate' ? 'batch_approval' : data?.kind;
  const st = KIND_STYLES[styleKind] || KIND_STYLES.session_running;
  const iconName = data?.icon || st.icon;
  const actions = Array.isArray(data?.actions) ? data.actions : [];
  const hasProgress = typeof data?.progress === 'number' && Number.isFinite(data.progress);
  const pct = hasProgress ? Math.max(0, Math.min(100, data.progress)) : 0;

  return e(
    'div',
    {
      className: 'flow-node',
      'data-node-id': id,
      'data-node-kind': styleKind || 'session_running',
      style: {
        background: 'var(--color-sheet, #111A2B)',
        border: `1px ${st.dashed ? 'dashed' : 'solid'} ${st.border}`,
        borderRadius: '10px',
        boxShadow: st.glow,
        width: '220px',
        boxSizing: 'border-box',
        padding: '8px 10px',
        cursor: 'pointer',
        position: 'relative',
      },
    },
    [
      e(Handle, {
        key: 't-top',
        type: 'target',
        position: Position.Top,
        className: 'flow-node-handle',
        style: { background: st.border, border: 'none', width: 6, height: 6 },
      }),
      e(Handle, {
        key: 't-left',
        type: 'target',
        position: Position.Left,
        id: 'left',
        className: 'flow-node-handle',
        style: { background: st.border, border: 'none', width: 6, height: 6 },
      }),
      e(
        'div',
        { key: 'row', className: 'flow-node-row' },
        [
          e(
            'div',
            {
              key: 'ico',
              className: 'flow-node-icon',
              'data-icon': iconName,
              style: {
                background: `var(--flow-icon-bg, ${st.iconBg})`,
                color: `var(--flow-icon-color, ${st.iconColor})`,
                width: '26px',
                height: '26px',
                borderRadius: '6px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              },
            },
            renderIcon(e, iconName, 15),
          ),
          e(
            'div',
            { key: 'txt', className: 'flow-node-text' },
            [
              e(
                'span',
                {
                  key: 'title',
                  className: 'flow-node-title',
                },
                data?.title ?? '',
              ),
              e(
                'span',
                {
                  key: 'sub',
                  className: 'flow-node-subtitle',
                },
                data?.subtitle ?? '',
              ),
            ],
          ),
        ],
      ),
      data?.badge
        ? e(
            'div',
            {
              key: 'foot',
              className: 'flow-node-footer',
            },
            [
              e(
                'span',
                {
                  key: 'badge',
                  className: 'flow-node-badge',
                  style: {
                    background: `var(--flow-badge-bg, ${st.badgeBg})`,
                    color: `var(--flow-badge-text, ${st.badgeText})`,
                    fontSize: '9px',
                    fontWeight: 600,
                    padding: '1px 6px',
                    borderRadius: '9999px',
                  },
                },
                data.badge,
              ),
              data?.hint
                ? e('span', { key: 'hint', className: 'flow-node-hint' }, data.hint)
                : null,
            ],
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
      hasProgress
        ? e(
            'div',
            {
              key: 'bar-wrap',
              className: 'flow-node-progress',
            },
            e('div', {
              className: 'flow-node-progress-bar',
              style: {
                width: `${pct}%`,
                height: '100%',
                background: st.border,
              },
            }),
          )
        : null,
      e(Handle, {
        key: 's-bot',
        type: 'source',
        position: Position.Bottom,
        className: 'flow-node-handle',
        style: { background: st.border, border: 'none', width: 6, height: 6 },
      }),
      e(Handle, {
        key: 's-right',
        type: 'source',
        position: Position.Right,
        id: 'right',
        className: 'flow-node-handle',
        style: { background: st.border, border: 'none', width: 6, height: 6 },
      }),
    ],
  );
}

const NODE_TYPES = { orchestratorNode: OrchestratorNode, relie: OrchestratorNode };

function createFlowApp({ React, rawRF, ReactFlow }) {
  const e = React.createElement;
  const { useState, useCallback, useEffect, useMemo, useRef } = React;
  const { Background, Controls, MarkerType, useNodesState, useEdgesState } = rawRF;
  const ActionContext = getActionContext(React);

  return function FlowApp({ nodes: rawNodes, edges: rawEdges, onNodeClick, onAction }) {
    const initialNodes = useMemo(() => normalizeNodes(rawNodes), []);
    const initialEdges = useMemo(() => normalizeEdges(rawEdges, MarkerType), []);
    const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
    const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);
    const [expanded, setExpanded] = useState(false);

    const onNodeClickRef = useRef(onNodeClick);
    onNodeClickRef.current = onNodeClick;

    const onActionRef = useRef(onAction);
    onActionRef.current = onAction;

    const rfRef = useRef(null);
    const prevNodeSigRef = useRef('');

    const stableAction = useCallback((ref, id) => {
      onActionRef.current?.(ref, id);
    }, []);

    const handleNodeClick = useCallback((ev, node) => {
      onNodeClickRef.current?.(ev, node);
    }, []);

    useEffect(() => {
      const normalized = normalizeNodes(rawNodes);
      setNodes(normalized);
      const sig = normalized.map((n) => n.id).join('|');
      if (sig && sig !== prevNodeSigRef.current) {
        prevNodeSigRef.current = sig;
        const fit = () => {
          try {
            rfRef.current?.fitView?.({ padding: 0.14 });
          } catch {
            // ignore in headless/mock environments
          }
        };
        const raf = globalThis.requestAnimationFrame ?? ((fn) => setTimeout(fn, 16));
        raf(fit);
        const t = setTimeout(fit, 90);
        t.unref?.();
        return () => clearTimeout(t);
      }
      return undefined;
    }, [rawNodes, setNodes]);

    useEffect(() => {
      setEdges(normalizeEdges(rawEdges, MarkerType));
    }, [rawEdges, setEdges]);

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
              nodes,
              edges,
              onInit: (inst) => {
                if (!isExpanded) rfRef.current = inst;
                try {
                  inst?.fitView?.({ padding: 0.14 });
                } catch {
                  // ignore
                }
              },
              onNodesChange,
              onEdgesChange,
              onNodeClick: handleNodeClick,
              nodeTypes: NODE_TYPES,
              fitView: true,
              fitViewOptions: { padding: 0.14 },
              minZoom: 0.45,
              maxZoom: 1.6,
              proOptions: { hideAttribution: true },
            },
            [
              e(Background, { key: 'bg', variant: 'dots', gap: 18, size: 1, color: 'var(--color-line, #1F2A3D)' }),
              e(Controls, { key: 'ctrl', showInteractive: false }),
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
export function mountFlow(host, { nodes = [], edges = [], onNodeClick, onAction } = {}) {
  if (!host) {
    throw new TypeError('mountFlow requires a host element');
  }

  const runtime = getRuntime();
  const { React, ReactDOM, ReactFlow } = runtime;
  if (!React || !ReactDOM || !ReactFlow) {
    throw new Error('React, ReactDOM, and ReactFlow globals are required to mount flow');
  }

  const FlowApp = createFlowApp(runtime);
  let state = { nodes, edges, onNodeClick, onAction };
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
