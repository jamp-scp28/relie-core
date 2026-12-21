// One short entrance per surface. A second navigation replaces the first animation
// immediately, without delaying DOM updates, focus or scroll restoration.
const entrances = new WeakMap();

export function reveal(el, { x = 0, y = 0, scale = 1, opacity = 0, duration = 240, delay = 0 } = {}) {
  if (!el?.animate) return;
  entrances.get(el)?.cancel();
  const doc = el.ownerDocument;
  if (doc?.hidden || doc?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
  const from = { opacity };
  const to = { opacity: 1 };
  if (x || y) {
    from.translate = `${x}px ${y}px`;
    to.translate = 'none';
  }
  if (scale !== 1) {
    from.scale = String(scale);
    to.scale = '1';
  }
  const animation = el.animate([from, to], {
    duration,
    delay,
    fill: 'backwards',
    easing: 'cubic-bezier(.22, 1, .36, 1)',
  });
  entrances.set(el, animation);
  animation.onfinish = () => {
    if (entrances.get(el) === animation) entrances.delete(el);
  };
}
