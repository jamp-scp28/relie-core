import { h } from '../lib/h.mjs';
import { renderDiagramSvg } from '../lib/diagram-svg.mjs';

function icon(d) {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
  h('path', { d }));
}

export function diagramExpand(block) {
  if (!['flow', 'sequence'].includes(block?.kind)) return null;
  return h('button', { type: 'button', class: 'diagram-expand', 'aria-haspopup': 'dialog',
    'aria-label': 'Expand ' + (block.title || block.kind + ' diagram'),
    onClick(event) {
      event.stopPropagation();
      openDiagram(block, event.currentTarget);
    },
  }, icon('M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5'), 'Expand');
}

let serial = 0;
function openDiagram(block, trigger) {
  const title = block.title || (block.kind === 'flow' ? 'Flow diagram' : 'Sequence diagram');
  // Keep the inline comment targets intact, even if the chat re-renders.
  const svg = renderDiagramSvg({ ...block, target_id: 'viewer-' + ++serial });
  const { width, height } = svg.viewBox.baseVal;
  const stage = h('div', { class: 'diagram-stage', tabindex: 0, 'aria-label': 'Diagram. Use arrow keys to pan.' }, svg);
  const percent = h('output', { 'aria-label': 'Zoom' });
  let scale = 1, fitScale = 1, drag;
  function zoom(next, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    const px = (stage.scrollLeft + x - Math.max(0, (stage.clientWidth - width * scale) / 2)) / scale;
    const py = (stage.scrollTop + y - Math.max(0, (stage.clientHeight - height * scale) / 2)) / scale;
    scale = Math.max(Math.min(.25, fitScale), Math.min(5, next));
    svg.style.width = width * scale + 'px';
    svg.style.height = height * scale + 'px';
    stage.scrollLeft = px * scale - x;
    stage.scrollTop = py * scale - y;
    percent.textContent = Math.round(scale * 100) + '%';
    minus.disabled = scale <= Math.min(.25, fitScale);
    plus.disabled = scale >= 5;
    stage.classList.toggle('can-pan', stage.scrollWidth > stage.clientWidth || stage.scrollHeight > stage.clientHeight);
  }
  function fit() {
    previousWidth = dialog.clientWidth;
    previousHeight = dialog.clientHeight;
    fitScale = Math.min(1.6, (stage.offsetWidth - 32) / width, (stage.offsetHeight - 32) / height);
    zoom(fitScale);
  }
  const control = (name, content, onClick) => h('button', {
    type: 'button', title: name, 'aria-label': name, onClick,
  }, content);
  const minus = control('Zoom out', icon('M5 12h14'), () => zoom(scale / 1.25));
  const plus = control('Zoom in', icon('M5 12h14M12 5v14'), () => zoom(scale * 1.25));
  const close = control('Close diagram', icon('M6 6l12 12M6 18L18 6'), () => dialog.close());
  const dialog = h('dialog', { class: 'diagram-viewer', 'aria-label': title },
    h('header', null, icon(block.kind === 'flow' ? 'M3 8h6v8H3zM15 8h6v8h-6zM9 12h6' : 'M5 3v18M19 3v18M5 8h14M5 16h14'),
      h('strong', { title }, title), close),
    stage,
    h('footer', null, h('span', null, 'Drag to pan · Scroll to zoom'),
      h('div', { class: 'diagram-controls' }, minus, percent, plus,
        control('Actual size', '100%', () => zoom(1)), control('Fit to window', 'Fit', fit))));
  dialog.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') zoom(scale * 1.25);
    else if (e.key === '-') zoom(scale / 1.25);
    else if (e.key === '0') fit();
    else return;
    e.preventDefault();
  });
  dialog.addEventListener('click', e => {
    if (e.target === dialog && !drag) dialog.close();
  });
  stage.addEventListener('wheel', e => {
    e.preventDefault();
    const box = stage.getBoundingClientRect();
    zoom(scale * Math.exp(-Math.max(-.4, Math.min(.4, e.deltaY * (e.deltaMode ? .06 : .002)))),
      e.clientX - box.left, e.clientY - box.top);
  }, { passive: false });
  const pointers = new Map();
  function gesture() {
    const [a, b = a] = pointers.values();
    if (!a) return null;
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
      span: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
  }
  stage.addEventListener('pointerdown', e => {
    if (e.button !== 0 || pointers.size >= 2) return;
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
    drag = gesture();
  });
  stage.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, e);
    const next = gesture();
    if (drag.span && next.span) {
      const box = stage.getBoundingClientRect();
      zoom(scale * next.span / drag.span, drag.x - box.left, drag.y - box.top);
    }
    stage.scrollLeft += drag.x - next.x;
    stage.scrollTop += drag.y - next.y;
    drag = next;
  });
  stage.addEventListener('lostpointercapture', e => {
    pointers.delete(e.pointerId);
    drag = gesture();
  });
  let previousWidth, previousHeight;
  const observer = new ResizeObserver(() => {
    if (dialog.open && (dialog.clientWidth !== previousWidth || dialog.clientHeight !== previousHeight)) fit();
  });
  dialog.addEventListener('close', () => {
    observer.disconnect();
    dialog.remove();
    trigger.focus({ preventScroll: true });
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  fit();
  observer.observe(dialog);
}
