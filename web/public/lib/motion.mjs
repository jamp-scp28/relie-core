// One short entrance per surface. A second navigation replaces the first animation
// immediately, without delaying DOM updates, focus or scroll restoration.
const entrances = new WeakMap();

export function reveal(el, { x = 0, y = 0, opacity = 0.35, duration = 200, delay = 0 } = {}) {
  if (!el?.animate) return;
  entrances.get(el)?.cancel();
  const doc = el.ownerDocument;
  if (doc?.hidden || doc?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
  const animation = el.animate([
    { opacity, translate: `${x}px ${y}px` },
    { opacity: 1, translate: 'none' },
  ], { duration, delay, fill: 'backwards', easing: 'cubic-bezier(.2, 0, 0, 1)' });
  entrances.set(el, animation);
  animation.onfinish = () => {
    if (entrances.get(el) === animation) entrances.delete(el);
  };
}
