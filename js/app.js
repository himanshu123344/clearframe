import {
  Input, Output, Conversion, ALL_FORMATS, BlobSource, BufferTarget, StreamTarget,
  Mp4OutputFormat, WebMOutputFormat, CanvasSink, QUALITY_HIGH, QUALITY_VERY_HIGH,
  canEncodeVideo,
} from '../vendor/mediabunny.min.mjs';
import { regionFor, buildPlan, applyPlan, bestCloneSource } from './engine.js';

const $ = (id) => document.getElementById(id);
const canvas = $('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
const video = document.createElement('video');
video.playsInline = true;
video.preload = 'auto';

const state = { file: null, url: null, boxes: [], selected: null, view: 'after', drag: null, job: 0, exporting: false, conversion: null, nextId: 1 };

function banner(message, type = '') {
  $('banner').textContent = message;
  $('banner').className = `banner ${type}${message ? '' : ' hidden'}`;
}
const settings = () => ({
  method: document.querySelector('input[name=method]:checked').value,
  maskMode: $('maskMode').value,
  sensitivity: +$('sensitivity').value,
  grow: +$('grow').value,
});
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ---------- loading ---------- */
function load(file) {
  if (!file || state.exporting) return;
  banner('');
  if (state.url) URL.revokeObjectURL(state.url);
  Object.assign(state, { file, url: URL.createObjectURL(file), boxes: [], selected: null });
  state.job++;
  video.src = state.url;
  video.onloadeddata = () => {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    $('seek').max = video.duration;
    $('seek').value = 0;
    $('meta').textContent = `${file.name} · ${canvas.width}×${canvas.height}`;
    $('drop').classList.add('hidden');
    $('work').classList.remove('hidden');
    $('changeBtn').classList.remove('hidden');
    listBoxes();
    render();
  };
  video.onerror = () => banner('Ye video browser decode nahi kar pa raha. H.264 MP4 ya WebM try karein.', 'error');
}

/* ---------- analysis ---------- */
function sourceOf(box) {
  return { x: clamp(Math.round(box.sx), 0, canvas.width - box.w), y: clamp(Math.round(box.sy), 0, canvas.height - box.h) };
}

async function sampleRegions(regions, count = 24) {
  const input = new Input({ source: new BlobSource(state.file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) throw new Error('Is browser me video decode support nahi hai. Latest Chrome ya Edge use karein.');
    const start = await track.getFirstTimestamp();
    const end = await track.computeDuration();
    const times = Array.from({ length: count }, (_, i) => start + ((end - start) * (i + 0.5)) / count);
    const sink = new CanvasSink(track, { poolSize: 1 });
    const scratch = document.createElement('canvas');
    scratch.width = canvas.width;
    scratch.height = canvas.height;
    const sctx = scratch.getContext('2d', { willReadFrequently: true });
    const frames = regions.map(() => []);
    for await (const item of sink.canvasesAtTimestamps(times)) {
      if (!item) continue;
      sctx.drawImage(item.canvas, 0, 0, scratch.width, scratch.height);
      regions.forEach((r, i) => frames[i].push(sctx.getImageData(r.x, r.y, r.w, r.h).data));
    }
    return frames;
  } finally {
    input.dispose();
  }
}

// Plans every box that changed. The fill is planned on the frame currently shown.
async function analyze() {
  const job = ++state.job;
  const s = settings();
  const todo = state.boxes.filter((b) => !b.plan && b.w >= 8 && b.h >= 8);
  if (!todo.length) return render();
  $('busy').classList.remove('hidden');
  $('exportBtn').disabled = true;
  try {
    const regions = todo.map((b) => regionFor(b, canvas.width, canvas.height, s.method === 'clone' ? sourceOf(b) : null));
    const frames = await sampleRegions(regions);
    if (job !== state.job) return;
    const raw = document.createElement('canvas');
    raw.width = canvas.width;
    raw.height = canvas.height;
    const rctx = raw.getContext('2d', { willReadFrequently: true });
    rctx.drawImage(video, 0, 0, raw.width, raw.height);
    todo.forEach((box, i) => {
      const r = regions[i], src = sourceOf(box);
      box.region = r;
      box.plan = buildPlan({
        ...s, frames: frames[i], reference: rctx.getImageData(r.x, r.y, r.w, r.h).data, w: r.w, h: r.h,
        rect: { x: box.x - r.x, y: box.y - r.y, w: box.w, h: box.h },
        sourceOffset: { dx: src.x - box.x, dy: src.y - box.y },
      });
    });
    const plans = todo.map((b) => b.plan);
    if (plans.some((p) => !p.found)) banner('Watermark pixels auto detect nahi hue, poora box use ho raha hai. Sensitivity badha kar dekhein.');
    else if (plans.some((p) => p.usableRatio !== null && p.usableRatio < 0.5)) banner('Ye watermark zyada solid hai ya background static hai. Smart Fill behtar rahega.');
    else banner('');
  } catch (err) {
    if (job === state.job) banner(err.message, 'error');
  }
  if (job !== state.job) return;
  $('busy').classList.add('hidden');
  $('exportBtn').disabled = false;
  render();
}

function replan() {
  state.boxes.forEach((b) => { b.plan = null; });
  analyze();
}

/* ---------- drawing ---------- */
function cleanFrame(target) {
  for (const box of state.boxes) {
    if (!box.plan) continue;
    const r = box.region, img = target.getImageData(r.x, r.y, r.w, r.h);
    applyPlan(img.data, box.plan);
    target.putImageData(img, r.x, r.y);
  }
}

function render() {
  if (!video.videoWidth || state.exporting) return;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  if (state.view === 'after') cleanFrame(ctx);
  if (state.view === 'mask') {
    for (const box of state.boxes) {
      if (!box.plan) continue;
      const r = box.region, img = ctx.getImageData(r.x, r.y, r.w, r.h);
      box.plan.mask.forEach((m, i) => { if (m) img.data.set([239, 68, 68, 255], i * 4); });
      ctx.putImageData(img, r.x, r.y);
    }
  }
  if (!video.paused) return;
  const k = canvas.width / (canvas.getBoundingClientRect().width || canvas.width);
  ctx.save();
  ctx.lineWidth = Math.max(1, 1.5 * k);
  for (const box of state.boxes) {
    ctx.strokeStyle = box.id === state.selected ? '#2563eb' : '#93c5fd';
    ctx.strokeRect(box.x - 1, box.y - 1, box.w + 2, box.h + 2);
    if (box.id === state.selected) {
      ctx.fillStyle = '#2563eb';
      for (const [x, y] of corners(box)) ctx.fillRect(x - 4 * k, y - 4 * k, 8 * k, 8 * k);
    }
    if (settings().method === 'clone') {
      const s = sourceOf(box);
      ctx.strokeStyle = '#10b981';
      ctx.setLineDash([6 * k, 4 * k]);
      ctx.strokeRect(s.x, s.y, box.w, box.h);
      ctx.setLineDash([]);
    }
  }
  ctx.restore();
}

function listBoxes() {
  $('boxes').replaceChildren();
  if (!state.boxes.length) $('boxes').textContent = 'Video par box draw karein.';
  state.boxes.forEach((box, i) => {
    const row = document.createElement('div');
    row.className = `region${box.id === state.selected ? ' selected' : ''}`;
    row.textContent = `#${i + 1}  ${box.w}×${box.h} at (${box.x}, ${box.y})`;
    row.onclick = () => { state.selected = box.id; listBoxes(); render(); };
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn';
    del.textContent = 'Remove';
    del.onclick = (e) => {
      e.stopPropagation();
      if (state.exporting) return;
      state.boxes = state.boxes.filter((b) => b !== box);
      listBoxes();
      analyze();
      render();
    };
    row.append(del);
    $('boxes').append(row);
  });
}

/* ---------- pointer ---------- */
const corners = (b) => [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]];
function point(e) {
  const r = canvas.getBoundingClientRect(), k = canvas.width / r.width;
  return { x: Math.round(clamp((e.clientX - r.left) * k, 0, canvas.width)), y: Math.round(clamp((e.clientY - r.top) * (canvas.height / r.height), 0, canvas.height)), k };
}
const inside = (p, x, y, w, h) => p.x >= x && p.x <= x + w && p.y >= y && p.y <= y + h;

canvas.addEventListener('pointerdown', (e) => {
  if (state.exporting) return;
  e.preventDefault();
  video.pause();
  canvas.setPointerCapture(e.pointerId);
  const p = point(e), list = [...state.boxes].reverse();
  let box = null, mode = null, corner = -1;
  if (settings().method === 'clone') {
    box = list.find((b) => { const s = sourceOf(b); return inside(p, s.x, s.y, b.w, b.h); });
    if (box) mode = 'source';
  }
  const sel = state.boxes.find((b) => b.id === state.selected);
  if (!mode && sel) {
    corner = corners(sel).findIndex(([x, y]) => Math.abs(p.x - x) < 10 * p.k && Math.abs(p.y - y) < 10 * p.k);
    if (corner >= 0) { box = sel; mode = 'resize'; }
  }
  if (!mode) {
    box = list.find((b) => inside(p, b.x, b.y, b.w, b.h));
    if (box) mode = 'move';
  }
  if (!mode) {
    box = { id: state.nextId++, x: p.x, y: p.y, w: 0, h: 0, sx: 0, sy: 0 };
    state.boxes.push(box);
    mode = 'draw';
  }
  state.selected = box.id;
  state.drag = { mode, box, corner, start: p, orig: { ...box, ...(mode === 'source' ? sourceOf(box) : {}) } };
  listBoxes();
  render();
});

canvas.addEventListener('pointermove', (e) => {
  const d = state.drag;
  if (!d) return;
  const p = point(e), b = d.box, o = d.orig, dx = p.x - d.start.x, dy = p.y - d.start.y;
  if (d.mode === 'source') { b.sx = o.x + dx; b.sy = o.y + dy; }
  else if (d.mode === 'move') { b.x = clamp(o.x + dx, 0, canvas.width - b.w); b.y = clamp(o.y + dy, 0, canvas.height - b.h); }
  else {
    const anchor = d.mode === 'draw' ? [d.start.x, d.start.y] : corners(o)[3 - d.corner];
    b.x = Math.min(anchor[0], p.x); b.y = Math.min(anchor[1], p.y);
    b.w = Math.abs(p.x - anchor[0]); b.h = Math.abs(p.y - anchor[1]);
  }
  b.plan = null;
  render();
});

function endDrag() {
  const d = state.drag;
  if (!d) return;
  state.drag = null;
  const b = d.box;
  if (b.w < 8 || b.h < 8) state.boxes = state.boxes.filter((x) => x !== b);
  else if (d.mode === 'draw') { // default clone source: best matching neighbour
    const full = document.createElement('canvas');
    full.width = canvas.width;
    full.height = canvas.height;
    const fctx = full.getContext('2d', { willReadFrequently: true });
    fctx.drawImage(video, 0, 0, full.width, full.height);
    const s = bestCloneSource(fctx.getImageData(0, 0, full.width, full.height).data, full.width, full.height, b);
    b.sx = s.x;
    b.sy = s.y;
  }
  listBoxes();
  analyze();
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

/* ---------- playback & controls ---------- */
function loop() {
  render();
  $('seek').value = video.currentTime;
  $('time').textContent = clock(video.currentTime);
  if (!video.paused) requestAnimationFrame(loop);
}
video.addEventListener('play', () => { $('play').textContent = 'Pause'; requestAnimationFrame(loop); });
video.addEventListener('pause', () => { $('play').textContent = 'Play'; render(); });
video.addEventListener('seeked', () => { $('time').textContent = clock(video.currentTime); render(); });
$('play').onclick = () => (video.paused ? video.play() : video.pause());
$('seek').oninput = () => { video.currentTime = +$('seek').value; };

$('views').onclick = (e) => {
  const view = e.target.dataset.view;
  if (!view) return;
  state.view = view;
  for (const b of $('views').children) b.classList.toggle('active', b === e.target);
  render();
};
for (const el of document.querySelectorAll('input[name=method], #maskMode, #sensitivity, #grow')) {
  el.addEventListener('change', () => {
    $('maskOptions').classList.toggle('hidden', settings().method === 'clone');
    replan();
  });
}

$('drop').onclick = $('changeBtn').onclick = () => $('file').click();
$('drop').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } };
$('file').onchange = () => { load($('file').files[0]); $('file').value = ''; };
for (const type of ['dragover', 'dragleave', 'drop']) {
  document.addEventListener(type, (e) => {
    e.preventDefault();
    $('drop').classList.toggle('over', type === 'dragover');
    if (type === 'drop') load(e.dataTransfer.files[0]);
  });
}

/* ---------- export ---------- */
async function exportVideo() {
  if (state.exporting) return;
  if (!state.boxes.some((b) => b.plan)) return banner('Pehle watermark par box draw karein.', 'error');
  if (!('VideoEncoder' in window)) return banner('Export ke liye latest Chrome, Edge ya Safari chahiye.', 'error');
  video.pause();

  const base = state.file.name.replace(/\.[^.]+$/, '');
  const mp4 = await canEncodeVideo('avc', { width: canvas.width, height: canvas.height });
  const ext = mp4 ? 'mp4' : 'webm';
  const name = `${base}_clearframe.${ext}`;

  // Big files are streamed straight to disk so low-RAM machines do not run out of memory.
  let writable = null;
  if (state.file.size > 200e6 && window.showSaveFilePicker) {
    try { writable = await (await window.showSaveFilePicker({ suggestedName: name })).createWritable(); }
    catch { return; }
  }

  state.exporting = true;
  $('exportBtn').disabled = $('changeBtn').disabled = true;
  $('progressBox').classList.remove('hidden');
  $('progress').value = 0;
  banner('Export chal raha hai. Is tab ko khula rakhein.');

  const input = new Input({ source: new BlobSource(state.file), formats: ALL_FORMATS });
  try {
    const target = writable ? new StreamTarget(writable, { chunked: true }) : new BufferTarget();
    const output = new Output({ format: mp4 ? new Mp4OutputFormat() : new WebMOutputFormat(), target });
    let frame = null, fctx = null;
    const conversion = await Conversion.init({
      input,
      output,
      video: {
        codec: mp4 ? 'avc' : 'vp9',
        bitrate: $('quality').value === 'high' ? QUALITY_HIGH : QUALITY_VERY_HIGH,
        forceTranscode: true,
        allowRotationMetadata: false,
        process: (sample) => {
          if (!frame) {
            frame = new OffscreenCanvas(canvas.width, canvas.height);
            fctx = frame.getContext('2d', { willReadFrequently: true });
          }
          sample.draw(fctx, 0, 0, frame.width, frame.height);
          cleanFrame(fctx);
          return frame;
        },
      },
    });
    if (!conversion.isValid || conversion.discardedTracks.some((d) => d.track.type === 'video')) {
      throw new Error('Is video ko is browser me encode nahi kiya ja sakta.');
    }
    const lostAudio = conversion.discardedTracks.some((d) => d.track.type === 'audio');
    state.conversion = conversion;
    conversion.onProgress = (p) => { $('progress').value = p; };
    await conversion.execute();

    if (!writable) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([target.buffer], { type: `video/${ext}` }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }
    banner(`Export complete: ${name}${lostAudio ? ' (audio format support nahi hua, video bina audio hai)' : ''}`, 'success');
  } catch (err) {
    if (writable) await writable.abort().catch(() => {});
    banner(/cancel/i.test(err.name + err.message) ? 'Export cancel ho gaya.' : `Export fail: ${err.message}`, 'error');
  } finally {
    input.dispose();
    state.exporting = false;
    state.conversion = null;
    $('exportBtn').disabled = $('changeBtn').disabled = false;
    $('progressBox').classList.add('hidden');
    render();
  }
}
$('exportBtn').onclick = exportVideo;
$('cancelBtn').onclick = () => state.conversion?.cancel();
