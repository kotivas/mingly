// The ring around the avatar (or the tile) of the player on turn. It drains over the turn and turns red
// near the end; the styles are in styles/components/turn-ring.css. `timer.remaining()` is read now, so
// the ring starts at the right point however long a repaint was held back, and the CSS animation then
// runs on its own until the next paint. Without a clock it is a plain full ring.

export function turnRing(timer) {
  const ring = document.createElement('span');
  ring.className = 'turn-ring';
  const total = timer?.totalMs ?? null;
  const left = timer?.remaining() ?? null;
  if (!total || left === null) {
    ring.classList.add('static');
    return ring;
  }
  ring.style.setProperty('--turn-ms', `${total}ms`);
  // A negative delay starts the animation part-way through.
  ring.style.setProperty('--turn-delay', `${Math.min(0, left - total)}ms`);
  return ring;
}
