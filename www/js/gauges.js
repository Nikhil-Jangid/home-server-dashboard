// Radial gauges (SVG) and sparklines (canvas).
import { cssColor } from './format.js';

const ARC = 240.3; // 75% of 2π·51 → the 270° arc

export function gaugeDash(pct) {
  const p = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  return ((p / 100) * ARC).toFixed(1) + ' 320.4';
}

export function setGauge(root, pct, color, text) {
  const value = root.querySelector('.value');
  value.setAttribute('stroke-dasharray', gaugeDash(pct));
  value.style.stroke = color; // a style, not the attribute: presentation attributes can't take var()
  root.querySelector('.gauge-num').textContent = text;
}

export function sparkPoints(data, w, h, max, min = 0) {
  const step = w / 59;
  const lo = Number.isFinite(min) ? min : 0;
  const m = Number.isFinite(max) && max > lo ? max - lo : 0; // no usable scale → flat line on the baseline
  return data.map((v, i) => {
    const r = m && Number.isFinite(v) ? Math.min(Math.max(v - lo, 0), m) / m : 0;
    return [Math.round(i * step * 100) / 100, Math.round((h - 3 - r * (h - 6)) * 100) / 100];
  });
}

/**
 * One easing step of displayed values toward targets. A value snaps once it is within
 * 0.05% of its own range (so percentages and bytes/s settle alike). Returns true while anything is still moving.
 */
export function easeStep(disp, tgt, ranges = {}) {
  let moving = false;
  for (const k in tgt) {
    const d = tgt[k] - disp[k];
    const eps = (ranges[k] > 0 ? ranges[k] : 100) * 0.0005;
    if (Math.abs(d) > eps) { disp[k] += d * 0.16; moving = true; } else disp[k] = tgt[k];
  }
  return moving;
}

/**
 * A y-range that fits the data with some headroom, so a line hovering around 12% fills the graph
 * instead of hugging the floor. Never narrower than minSpan, so jitter isn't blown up into noise,
 * and always inside [floor, ceil].
 */
export function zoomRange(data, { floor = 0, ceil = 100, minSpan = 10 } = {}) {
  const vals = data.filter(Number.isFinite);
  if (!vals.length) return { min: floor, max: ceil };
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max((hi - lo) * 0.15, (minSpan - (hi - lo)) / 2, 0);
  lo -= pad; hi += pad;
  if (lo < floor) { hi += floor - lo; lo = floor; }
  if (hi > ceil) { lo -= hi - ceil; hi = ceil; }
  return { min: Math.max(floor, lo), max: Math.min(ceil, hi) };
}

/** One bar per value (0-100), side by side across w, rising from the bottom of h; at least 1 px tall. */
export function barRects(values, w, h, gap = 1) {
  if (!values.length || !w || !h) return [];
  const slot = w / values.length, g = slot > 3 ? gap : 0;
  return values.map((v, i) => {
    const p = Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0;
    const bh = Math.max(1, Math.round((p / 100) * (h - 2) * 100) / 100);
    return { x: Math.round(i * slot * 100) / 100, y: Math.round((h - bh) * 100) / 100, w: Math.max(0.5, Math.round((slot - g) * 100) / 100), h: bh };
  });
}

function prepCanvas(canvas) {
  if (!canvas) return null;
  const dpr = globalThis.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return null;
  const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
  if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
  const c = canvas.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  return { c, w, h };
}

/** Current load of many CPU threads at once, one bar each; colorOf(value) picks each bar's colour. */
export function drawBars(canvas, values, { colorOf, readVar } = {}) {
  const p = prepCanvas(canvas);
  if (!p) return;
  const { c, w, h } = p;
  for (const [i, r] of barRects(values, w, h).entries()) {
    c.fillStyle = cssColor(colorOf ? colorOf(values[i]) : 'var(--healthy)', readVar);
    c.fillRect(r.x, r.y, r.w, r.h);
  }
}

/** Colours may be 'var(--token)': they are resolved on every draw, so a theme switch shows on the next frame. */
export function drawSpark(canvas, series, { max, min = 0, readVar } = {}) {
  const p = prepCanvas(canvas);
  if (!p) return;
  const { c, w, h } = p;
  const col = v => cssColor(v, readVar);
  c.strokeStyle = col('var(--spark-grid)');
  c.lineWidth = 1;
  c.beginPath(); c.moveTo(0, h - 0.5); c.lineTo(w, h - 0.5); c.stroke();
  const top = max || Math.max(1, ...series.flatMap(s => s.data.filter(Number.isFinite)));
  for (const s of series) {
    if (s.data.length < 2) continue;
    const pts = sparkPoints(s.data, w, h, top, min);
    c.beginPath();
    pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
    c.strokeStyle = col(s.color); c.lineWidth = 1.6; c.lineJoin = 'round'; c.stroke();
    if (s.fill) {
      c.lineTo(pts[pts.length - 1][0], h); c.lineTo(0, h); c.closePath();
      c.fillStyle = col(s.fill); c.fill();
    }
  }
}
