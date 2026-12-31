/* The pup's moves (adapted from Fetch's Catch, app/play.mjs, Apache-2.0), put into a page's one script by core/ui.ts. One pup on a page at a time.
   It watches the pointer (or the last tap), and a press makes it toss its ball and catch it. It moves only by custom
   properties on its button, which the drawing's rules (ui.css) read through the <use>. Reduced motion keeps it still. */
const PUP = (() => {
  const sin = x => Math.sin(x * Math.PI), unit = x => Math.max(-1, Math.min(1, x));
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const LENGTH = { play: 850, cheer: 1050 };
  let pointer = null, frame = 0, action = null, x = 0, y = 0, previous = 0;
  const visible = () => { const n = document.querySelector('.pup'); return n && n.getClientRects().length ? n : null; };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(draw); };
  function react(which, node = visible()) {
    if (!node || reduced.matches) return;
    if (which === 'play' && action && action.which === 'play' && action.node === node) { action.reverse = !action.reverse; schedule(); return; }
    const box = node.getBoundingClientRect();
    action = { node, which, at: performance.now(), elapsed: 0, length: LENGTH[which], side: pointer && pointer.x < box.left + box.width / 2 ? -1 : 1 };
    schedule();
  }
  function draw(now) {
    frame = 0;
    const node = visible();
    if (action && action.node !== node) action = null;
    if (action) {
      action.elapsed += Math.max(0, now - action.at) * (action.reverse ? -1 : 1);
      action.at = now;
      if (action.elapsed >= action.length || (action.reverse && action.elapsed <= 0)) action = null;
    }
    if (!node) { x = y = 0; return; }
    const box = node.getBoundingClientRect(), cx = box.left + box.width * 0.5, cy = box.top + box.height * 0.35;
    const still = reduced.matches;
    const dx = pointer && !still ? unit((pointer.x - cx) / box.width) : 0, dy = pointer && !still ? unit((pointer.y - cy) / box.height) : 0;
    const ease = 1 - Math.exp(-Math.min(now - previous, 32) / 65);
    previous = now; x += (dx - x) * ease; y += (dy - y) * ease;
    const which = action && action.which, t = action ? action.elapsed / action.length : 0, moving = !!action && !still;
    const glad = node.dataset.glad === '1';
    const grin = action ? which === 'cheer' || (which === 'play' && t > 0.68) : glad;
    let tx = 0, ty = 0, spin = 0; // the throw: out to the side the pointer is not on, and back into the mouth
    if (moving && which === 'play') { const u = Math.min(1, t / 0.8); tx = action.side * 18 * sin(u); ty = -4 * 19 * u * (1 - u); spin = 360 * u; }
    const follow = moving && which === 'play' ? Math.min(1, Math.max(0, (0.84 - t) * 7), t * 10) : 0;
    const gx = still ? 0 : follow * unit(tx / 12) + (1 - follow) * x, gy = still ? 0 : follow * unit(ty / 15) + (1 - follow) * y;
    const lift = moving ? -3 * sin(t) + 1.6 * sin(t * 4) : 0;
    const wag = moving ? sin(t * 9) * sin(t) : 0;
    const ball = moving && which === 'play' && t < 0.8;
    const height = lift + gy * 1.4; // the shoulders move with the base of the neck; the front paws stay down
    const vars = {
      lean: 1.6 * gx + 'px', lift: height + 'px', stretch: 1 - height / 24, slant: -4 * gx + 'deg', turn: 10 * gx + 6 * wag + 'deg',
      'face-x': 0.5 * gx + 'px', 'face-y': 0.48 * gy + 'px', 'eye-x': 0.5 * gx + 'px', 'eye-y': 0.5 * gy + 'px',
      left: Math.max(0, -gx * 14 - 20 * wag) + 'deg', right: -Math.max(0, gx * 14 - 20 * wag) + 'deg', wag: 24 * wag + 'deg',
      joy: (glad ? 0.4 : 0) + (moving ? 0.55 * sin(t) : 0), smile: +!!grin, awake: +!grin, toy: +ball,
      mouth: +(!ball || Math.abs(tx) + Math.abs(ty) > 4), tx: tx + 'px', ty: ty + 'px', spin: spin + 'deg',
    };
    for (const k of Object.keys(vars)) if (node.style.getPropertyValue('--' + k) !== String(vars[k])) node.style.setProperty('--' + k, vars[k]);
    if (action || Math.abs(dx - x) + Math.abs(dy - y) > 0.003) schedule();
  }
  const look = e => { if (reduced.matches) return; pointer = { x: e.clientX, y: e.clientY }; schedule(); };
  document.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') look(e); }, { passive: true });
  document.addEventListener('pointerdown', look, { passive: true }); // on a phone it looks where you tap
  document.documentElement.addEventListener('pointerleave', () => { pointer = null; schedule(); });
  reduced.addEventListener('change', () => { pointer = action = null; x = y = 0; schedule(); });
  /** A pup button. glad: smiling, for a good round. */
  function el(opts) {
    const o = opts || {};
    const b = document.createElement('button');
    b.className = 'pup' + (o.big ? ' big' : '');
    b.type = 'button';
    b.setAttribute('aria-label', 'Throw the ball for the pup');
    b.onclick = () => react('play', b);
    if (o.glad) b.dataset.glad = '1';
    b.innerHTML = '<svg viewBox="0 0 96 72" aria-hidden="true" focusable="false"><use href="#s-watch"/></svg>';
    return b;
  }
  return { el, react, schedule };
})();
