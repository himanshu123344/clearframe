// ClearFrame removal engine: pure functions on RGBA pixel arrays (no DOM).
// No blur anywhere: pixels are either mathematically un-blended or copied from real texture.

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function regionFor(box, vw, vh, source) {
  const pad = Math.round(clamp(Math.max(box.w, box.h) * 0.5, 32, 90));
  let x0 = box.x - pad, y0 = box.y - pad, x1 = box.x + box.w + pad, y1 = box.y + box.h + pad;
  if (source) {
    x0 = Math.min(x0, source.x - 2); y0 = Math.min(y0, source.y - 2);
    x1 = Math.max(x1, source.x + box.w + 2); y1 = Math.max(y1, source.y + box.h + 2);
  }
  x0 = clamp(Math.floor(x0), 0, vw - 1); y0 = clamp(Math.floor(y0), 0, vh - 1);
  x1 = clamp(Math.ceil(x1), x0 + 1, vw); y1 = clamp(Math.ceil(y1), y0 + 1, vh);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function dilate(mask, w, h, r) {
  let cur = mask;
  for (let n = 0; n < r; n++) {
    const out = cur.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (cur[i]) continue;
      if ((x > 0 && cur[i - 1]) || (x < w - 1 && cur[i + 1]) || (y > 0 && cur[i - w]) || (y < h - 1 && cur[i + w])) out[i] = 1;
    }
    cur = out;
  }
  return cur;
}

function erode(mask, w, h, r) {
  const inv = mask.map((v) => (v ? 0 : 1));
  return dilate(inv, w, h, r).map((v) => (v ? 0 : 1));
}

function fillHoles(mask, w, h) {
  const outside = new Uint8Array(w * h);
  const stack = [];
  const push = (i) => { if (!mask[i] && !outside[i]) { outside[i] = 1; stack.push(i); } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop(), x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  return outside.map((v) => (v ? 0 : 1));
}

// rect is the user's box in region coordinates. Keep a 1px known border around the region.
function boxMask(w, h, rect) {
  const m = new Uint8Array(w * h);
  for (let y = Math.max(1, rect.y); y < Math.min(h - 1, rect.y + rect.h); y++)
    for (let x = Math.max(1, rect.x); x < Math.min(w - 1, rect.x + rect.w); x++) m[y * w + x] = 1;
  return m;
}

// Watermark edges stay put while the picture behind changes, so the median gradient
// across frames keeps the logo and cancels the background.
export function detectMask(frames, w, h, rect, { sensitivity = 50, grow = 2 } = {}) {
  const inside = boxMask(w, h, rect);
  const luma = frames.map((d) => {
    const l = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) l[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    return l;
  });
  const n = frames.length, gx = new Float32Array(n), gy = new Float32Array(n);
  const threshold = 4 + (100 - sensitivity) * 0.3;
  const edges = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    if (!inside[i]) continue;
    for (let f = 0; f < n; f++) {
      gx[f] = (luma[f][i + 1] - luma[f][i - 1]) / 2;
      gy[f] = (luma[f][i + w] - luma[f][i - w]) / 2;
    }
    gx.sort(); gy.sort();
    if (Math.hypot(gx[n >> 1], gy[n >> 1]) > threshold) edges[i] = 1;
  }
  let m = erode(fillHoles(dilate(edges, w, h, 2), w, h), w, h, 2);
  m = dilate(m, w, h, grow);
  let count = 0;
  for (let i = 0; i < m.length; i++) { m[i] &= inside[i]; count += m[i]; }
  return count < 12 ? { mask: inside, found: false } : { mask: m, found: true };
}

// Smoothly interpolates values into the masked area from its border (Laplace solve).
function harmonic(values, mask, list, w, h, channels, iterations) {
  const known = mask.slice();
  let pending = Array.from(list);
  while (pending.length) { // onion-peel initial guess
    const next = [], done = [];
    for (const i of pending) {
      const x = i % w, nb = [];
      if (x > 0 && !known[i - 1]) nb.push(i - 1);
      if (x < w - 1 && !known[i + 1]) nb.push(i + 1);
      if (i >= w && !known[i - w]) nb.push(i - w);
      if (i < w * (h - 1) && !known[i + w]) nb.push(i + w);
      if (!nb.length) { next.push(i); continue; }
      for (let c = 0; c < channels; c++) {
        let s = 0;
        for (const j of nb) s += values[j * channels + c];
        values[i * channels + c] = s / nb.length;
      }
      done.push(i);
    }
    if (!done.length) break;
    for (const i of done) known[i] = 0;
    pending = next;
  }
  for (let it = 0; it < iterations; it++) for (const i of list) {
    const x = i % w, y = (i / w) | 0;
    const l = x > 0 ? i - 1 : i, r = x < w - 1 ? i + 1 : i, u = y > 0 ? i - w : i, d = y < h - 1 ? i + w : i;
    for (let c = 0; c < channels; c++) {
      const k = i * channels + c;
      const avg = (values[l * channels + c] + values[r * channels + c] + values[u * channels + c] + values[d * channels + c]) / 4;
      values[k] += 1.7 * (avg - values[k]);
    }
  }
}

const indices = (mask) => { const a = []; for (let i = 0; i < mask.length; i++) if (mask[i]) a.push(i); return Int32Array.from(a); };

// Exemplar-based fill (Criminisi). Returns, for every masked pixel, which real pixel to copy.
export function exemplarOffsets(data, mask, w, h, previous) {
  const R = 4, N = w * h;
  const img = Float32Array.from(data);
  const todo = mask.slice();
  const conf = new Float32Array(N);
  const src = new Int32Array(N).fill(-1);
  for (let i = 0; i < N; i++) conf[i] = mask[i] ? 0 : 1;

  const valid = new Uint8Array(N);
  let centers = [];
  for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) {
    let ok = true;
    for (let dy = -R; ok && dy <= R; dy++) for (let dx = -R; dx <= R; dx++) if (mask[(y + dy) * w + x + dx]) { ok = false; break; }
    if (ok) { valid[y * w + x] = 1; centers.push(y * w + x); }
  }
  if (!centers.length) return null;
  const step = Math.max(1, Math.round(Math.sqrt(centers.length / 5000)));
  const coarse = centers.filter((i) => (i % w) % step === 0 && ((i / w) | 0) % step === 0);
  if (!coarse.length) coarse.push(...centers);

  const gray = (i) => (img[i * 4] + img[i * 4 + 1] + img[i * 4 + 2]) / 3;
  const list = indices(mask);
  let remaining = list.length;

  const cache = new Float32Array(N).fill(-1);
  while (remaining > 0) {
    let best = -1, bestPri = -1;
    for (const i of list) {
      if (!todo[i]) continue;
      const x = i % w, y = (i / w) | 0;
      if (!((x > 0 && !todo[i - 1]) || (x < w - 1 && !todo[i + 1]) || (y > 0 && !todo[i - w]) || (y < h - 1 && !todo[i + w]))) continue;
      if (cache[i] >= 0) {
        if (cache[i] > bestPri) { bestPri = cache[i]; best = i; }
        continue;
      }
      let c = 0, area = 0, gxm = 0, gym = 0, gm = 0;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const px = x + dx, py = y + dy;
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        area++;
        const j = py * w + px;
        if (todo[j]) continue;
        c += conf[j];
        if (px > 0 && px < w - 1 && py > 0 && py < h - 1 && !todo[j - 1] && !todo[j + 1] && !todo[j - w] && !todo[j + w]) {
          const ax = (gray(j + 1) - gray(j - 1)) / 2, ay = (gray(j + w) - gray(j - w)) / 2;
          const mag = ax * ax + ay * ay;
          if (mag > gm) { gm = mag; gxm = ax; gym = ay; }
        }
      }
      c /= area;
      let nx = (x < w - 1 ? todo[i + 1] : 0) - (x > 0 ? todo[i - 1] : 0);
      let ny = (y < h - 1 ? todo[i + w] : 0) - (y > 0 ? todo[i - w] : 0);
      const len = Math.hypot(nx, ny) || 1;
      nx /= len; ny /= len;
      const strength = Math.abs(-gym * nx + gxm * ny) / 255; // edge flowing into the hole
      const pri = c * (strength + 0.002);
      cache[i] = pri;
      if (pri > bestPri) { bestPri = pri; best = i; }
    }
    if (best < 0) break;

    const bx = best % w, by = (best / w) | 0;
    const offs = [];
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const px = bx + dx, py = by + dy;
      if (px >= 0 && py >= 0 && px < w && py < h && !todo[py * w + px]) offs.push(dx, dy);
    }
    let match = -1, matchCost = Infinity;
    const tryCandidate = (q) => {
      let cost = (Math.abs((q % w) - bx) + Math.abs(((q / w) | 0) - by)) * 0.5; // prefer nearby texture
      for (let k = 0; k < offs.length && cost < matchCost; k += 2) {
        const p = ((by + offs[k + 1]) * w + bx + offs[k]) * 4, s = (q + offs[k + 1] * w + offs[k]) * 4;
        const a = img[p] - img[s], b = img[p + 1] - img[s + 1], c = img[p + 2] - img[s + 2];
        cost += a * a + b * b + c * c;
      }
      if (cost < matchCost) { matchCost = cost; match = q; }
    };
    // keep last frame's choice when it still fits (stops flicker)
    if (previous && previous[best] >= 0 && valid[previous[best]]) tryCandidate(previous[best]);
    // continue the copy already used by neighbours, then search everywhere
    for (let k = 0; k < offs.length; k += 2) {
      const p = (by + offs[k + 1]) * w + bx + offs[k];
      if (src[p] >= 0) { const q = src[p] - offs[k + 1] * w - offs[k]; if (valid[q]) tryCandidate(q); }
    }
    // when refreshing, a close enough match from the last plan skips the full search
    const goodEnough = previous && match >= 0 && matchCost < (offs.length / 2) * 150;
    if (!goodEnough) for (const q of coarse) tryCandidate(q);
    if (!goodEnough && step > 1 && match >= 0) {
      const mx = match % w, my = (match / w) | 0;
      for (let dy = -step; dy <= step; dy++) for (let dx = -step; dx <= step; dx++) {
        const q = (my + dy) * w + mx + dx;
        if (valid[q]) tryCandidate(q);
      }
    }

    const c = conf[best] = bestConfidence(conf, todo, bx, by, w, h, R);
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const px = bx + dx, py = by + dy;
      if (px < 0 || py < 0 || px >= w || py >= h) continue;
      const p = py * w + px;
      if (!todo[p]) continue;
      const s = match + dy * w + dx;
      src[p] = s; todo[p] = 0; conf[p] = c; remaining--;
      for (let k = 0; k < 3; k++) img[p * 4 + k] = img[s * 4 + k];
    }
    for (let y = Math.max(0, by - 2 * R - 1); y <= Math.min(h - 1, by + 2 * R + 1); y++)
      for (let x = Math.max(0, bx - 2 * R - 1); x <= Math.min(w - 1, bx + 2 * R + 1); x++) cache[y * w + x] = -1;
  }
  return src;
}

function bestConfidence(conf, todo, x, y, w, h, R) {
  let c = 0, area = 0;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    const px = x + dx, py = y + dy;
    if (px < 0 || py < 0 || px >= w || py >= h) continue;
    area++;
    if (!todo[py * w + px]) c += conf[py * w + px];
  }
  return c / area;
}

// Estimates a semi-transparent watermark (I = (1-a)*background + C) from many frames.
export function estimateOverlay(frames, mask, w, h) {
  const N = w * h, n = frames.length;
  const mean = new Float32Array(N * 3), std = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    let v = 0;
    for (let c = 0; c < 3; c++) {
      let s = 0, s2 = 0;
      for (let f = 0; f < n; f++) { const p = frames[f][i * 4 + c]; s += p; s2 += p * p; }
      mean[i * 3 + c] = s / n;
      v += Math.max(0, s2 / n - (s / n) ** 2);
    }
    std[i] = Math.sqrt(v / 3);
  }
  const list = indices(mask);
  const bgMean = mean.slice(), bgStd = std.slice();
  harmonic(bgMean, mask, list, w, h, 3, 120);
  harmonic(bgStd, mask, list, w, h, 1, 120);

  const alpha = new Float32Array(N), color = new Float32Array(N * 3), solid = new Uint8Array(N);
  let usable = 0;
  for (const i of list) {
    const a = bgStd[i] < 8 ? 1 : clamp(1 - std[i] / bgStd[i], 0, 1);
    if (a > 0.82) { solid[i] = 1; continue; } // opaque (or static background): must be filled
    alpha[i] = a; usable++;
  }
  // a little smoothing of the estimate (not of the picture) to reduce speckle
  const smooth = alpha.slice();
  for (const i of list) {
    const v = [];
    for (const j of [i, i - 1, i + 1, i - w, i + w]) if (mask[j] && !solid[j]) v.push(alpha[j]);
    if (v.length > 2) smooth[i] = v.sort((p, q) => p - q)[v.length >> 1];
  }
  for (const i of list) {
    if (solid[i]) continue;
    for (let c = 0; c < 3; c++) color[i * 3 + c] = mean[i * 3 + c] - (1 - smooth[i]) * bgMean[i * 3 + c];
  }
  return { alpha: smooth, color, solid, usableRatio: list.length ? usable / list.length : 0 };
}

// Builds everything needed to clean one region. `reference` is the frame used to plan the fill.
export function buildPlan({ frames, reference, w, h, rect, method, maskMode, sensitivity, grow, sourceOffset }) {
  let mask, found = true;
  if (maskMode === 'box' || method === 'clone') mask = boxMask(w, h, rect);
  else ({ mask, found } = detectMask(frames, w, h, rect, { sensitivity, grow }));

  const plan = { w, h, mask, found, method, overlay: null, fill: null, usableRatio: null };
  let fillMask = mask;
  if (method === 'unblend') {
    plan.overlay = estimateOverlay(frames, mask, w, h);
    plan.usableRatio = plan.overlay.usableRatio;
    fillMask = plan.overlay.solid;
  }
  const list = indices(fillMask);
  if (list.length) {
    let src;
    if (method === 'clone') {
      src = new Int32Array(w * h).fill(-1);
      for (const i of list) {
        const x = clamp((i % w) + sourceOffset.dx, 0, w - 1), y = clamp(((i / w) | 0) + sourceOffset.dy, 0, h - 1);
        src[i] = y * w + x;
      }
    } else {
      let base = reference;
      if (plan.overlay) { base = reference.slice(); unblend(base, plan.overlay, mask); }
      src = exemplarOffsets(base, fillMask, w, h);
      if (!src) throw new Error('Box bahut badi hai: aas-paas copy karne ke liye saaf jagah nahi bachi.');
    }
    plan.fill = { mask: fillMask, list, src, diff: new Float32Array(w * h * 3) };
    if (method !== 'clone') {
      const wide = dilate(fillMask, w, h, 5), ring = [];
      for (let i = 0; i < wide.length; i++) if (wide[i] && !fillMask[i]) ring.push(i);
      plan.fill.ring = Int32Array.from(ring);
      plan.fill.seen = null; // the first applied frame records its surroundings
    }
  }
  return plan;
}

function unblend(data, overlay, mask) {
  const { alpha, color, solid } = overlay;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || solid[i]) continue;
    const k = 1 / (1 - alpha[i]);
    for (let c = 0; c < 3; c++) data[i * 4 + c] = (data[i * 4 + c] - color[i * 3 + c]) * k;
  }
}

// Cleans one region of one frame in place.
export function applyPlan(data, plan) {
  const { w, h, mask, overlay, fill } = plan;
  if (overlay) unblend(data, overlay, mask);
  if (!fill) return;
  const { list, diff } = fill, m = fill.mask;
  if (fill.ring) refreshOffsets(data, fill, w, h);
  const { src } = fill;
  // colour difference between the copied texture and its surroundings, taken at the border
  diff.fill(0);
  const count = new Uint8Array(w * h);
  for (const p of list) {
    for (const d of [-1, 1, -w, w]) {
      const q = p + d, s = src[p] + d;
      if (m[q] || q < 0 || q >= w * h || s < 0 || s >= w * h || m[s]) continue;
      for (let c = 0; c < 3; c++) diff[q * 3 + c] += data[q * 4 + c] - data[s * 4 + c];
      count[q]++;
    }
  }
  const ring = m.slice(); // pixels without a border sample are solved, not treated as zero
  for (let q = 0; q < count.length; q++) {
    if (count[q]) for (let c = 0; c < 3; c++) diff[q * 3 + c] /= count[q];
    else if (!m[q]) ring[q] = 0;
  }
  harmonic(diff, ring, list, w, h, 3, 25);
  // cloned pixels stay essentially exact: only small colour mismatches are corrected, never smeared
  if (plan.method === 'clone') for (let i = 0; i < diff.length; i++) diff[i] = clamp(diff[i], -12, 12);
  const copy = new Uint8ClampedArray(list.length * 3);
  for (let n = 0; n < list.length; n++) {
    const p = list[n], s = src[p];
    for (let c = 0; c < 3; c++) copy[n * 3 + c] = data[s * 4 + c] + diff[p * 3 + c];
  }
  for (let n = 0; n < list.length; n++) for (let c = 0; c < 3; c++) data[list[n] * 4 + c] = copy[n * 3 + c];
}

// Re-plans the copy when the picture around the watermark has moved or changed.
function refreshOffsets(data, fill, w, h) {
  const { ring } = fill;
  const now = new Uint8ClampedArray(ring.length * 3);
  for (let n = 0; n < ring.length; n++) for (let c = 0; c < 3; c++) now[n * 3 + c] = data[ring[n] * 4 + c];
  if (fill.seen) {
    let sum = 0;
    for (let n = 0; n < now.length; n++) sum += Math.abs(now[n] - fill.seen[n]);
    if (sum / now.length < 5) return;
  }
  fill.src = exemplarOffsets(data, fill.mask, w, h, fill.src) || fill.src;
  fill.seen = now;
}

// Picks the clone source (left, right, above, below) whose surroundings match best.
export function bestCloneSource(data, vw, vh, box) {
  const gap = 12, m = 4;
  const spots = [[-box.w - gap, 0], [box.w + gap, 0], [0, -box.h - gap], [0, box.h + gap]];
  let best = null, bestCost = Infinity;
  for (const [dx, dy] of spots) {
    if (box.x + dx < 0 || box.y + dy < 0 || box.x + dx + box.w > vw || box.y + dy + box.h > vh) continue;
    let cost = 0, n = 0;
    for (let y = -m; y < box.h + m; y++) for (let x = -m; x < box.w + m; x++) {
      if (x >= 0 && x < box.w && y >= 0 && y < box.h) continue;
      const ax = box.x + x, ay = box.y + y, bx = ax + dx, by = ay + dy;
      if (ax < 0 || ay < 0 || ax >= vw || ay >= vh || bx < 0 || by < 0 || bx >= vw || by >= vh) continue;
      for (let c = 0; c < 3; c++) cost += Math.abs(data[(ay * vw + ax) * 4 + c] - data[(by * vw + bx) * 4 + c]);
      n++;
    }
    if (n && cost / n < bestCost) { bestCost = cost / n; best = { x: box.x + dx, y: box.y + dy }; }
  }
  return best || { x: Math.max(0, box.x - box.w - gap), y: box.y };
}
