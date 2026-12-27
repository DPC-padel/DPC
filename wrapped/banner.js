// Moving dots behind the DPC Wrap banner (home + Dashboard): rings of dots ripple in from the top and bottom edges.
(() => {
  const C = [[251, 238, 212], [255, 118, 85], [176, 161, 255], [107, 222, 219], [107, 222, 219]]; // the Wrap's colours, from the edge inwards
  const still = matchMedia('(prefers-reduced-motion:reduce)').matches;
  document.querySelectorAll('.wrap-ban').forEach(el => {
    const cv = el.querySelector('canvas'), g = cv.getContext('2d');
    let w, h, on = false, raf;
    const draw = ms => {
      const t = ms / 1000, s = 11, R = Math.min(w * .62, 520);
      g.clearRect(0, 0, w, h);
      for (let y = s / 2, r = 0; y < h + s; y += s * .87, r++) for (let x = w / 2 % s - s + (r % 2 ? s / 2 : 0); x < w + s; x += s) {
        const e = Math.hypot((x - w / 2) / R, Math.min(y, h - y) / (h * .35)), f = Math.max(0, 1 - e);
        const v = Math.min(1, f * 1.5) * (.5 + .5 * Math.sin(e * 11 - t * 1.5)), k = Math.min(3.99, e * 4), a = C[k | 0], b = C[(k | 0) + 1], m = k % 1;
        g.fillStyle = `rgba(${a.map((q, i) => q + (b[i] - q) * m | 0)},${.13 + Math.min(.87, v * 2)})`;
        g.beginPath(); g.arc(x, y, .8 + v * 4.3, 0, 7); g.fill();
      }
    };
    const loop = ms => { draw(ms); if (on && !still) raf = requestAnimationFrame(loop); };
    new ResizeObserver(() => {
      const d = Math.min(2, devicePixelRatio || 1); w = el.clientWidth; h = el.clientHeight;
      cv.width = w * d; cv.height = h * d; g.setTransform(d, 0, 0, d, 0, 0); draw(still ? 1000 : performance.now());
    }).observe(el);
    new IntersectionObserver(([x]) => { on = x.isIntersecting; cancelAnimationFrame(raf); if (on && w) raf = requestAnimationFrame(loop); }).observe(el); // rests while off screen
  });
})();
