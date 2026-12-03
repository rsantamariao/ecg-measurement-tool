// ECG Measurement Tool — interfaz. Todo el procesamiento ocurre en este navegador.
import { calibrate, measurePair, qtModule, lvhModule, rrFromPoints, rhythm, rotatePoint, rotatedSize, mean, csvEscape } from './core.mjs';

const VERSION = '1.0.0-experimental';
const MAX_PIXELS = 16_000_000; // límite seguro de lienzo en iOS/iPadOS Safari
const MAX_FILE = 40 * 1024 * 1024;
const LEADS = ['I', 'II', 'III', 'aVR', 'aVL', 'aVF', 'V1', 'V2', 'V3', 'V4', 'V5', 'V6'];
const TYPES = {
  P: { label: 'Onda P (duración)', kind: 't' }, PR: { label: 'Intervalo PR', kind: 't' },
  QRS: { label: 'Duración QRS', kind: 't' }, QT: { label: 'Intervalo QT', kind: 't' },
  RR: { label: 'Intervalo RR', kind: 't' }, TI: { label: 'Intervalo libre', kind: 't' },
  R: { label: 'Amplitud R', kind: 'a' }, S: { label: 'Amplitud S', kind: 'a' },
  P_A: { label: 'Amplitud P', kind: 'a' }, T_A: { label: 'Amplitud T', kind: 'a' },
  ST: { label: 'Desnivel ST', kind: 'a' }, A: { label: 'Amplitud libre', kind: 'a' },
};
const COLORS = { calH: '#7b2cbf', calV: '#7b2cbf', t: '#0062a3', a: '#c2410c', rr: '#b5179e', sel: '#f59f00' };

const $ = id => document.getElementById(id);
const canvas = $('view'), ctx = canvas.getContext('2d'), stage = $('stage');
const fmt = (x, d = 0) => Number.isFinite(x) ? x.toLocaleString('es-ES', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const uid = () => Math.random().toString(36).slice(2, 9);

const S = {
  file: null, // {name, size, type, sha256, page, pageCount}
  src: null, // lienzo fuente sin rotar
  pdf: null, pdfBytes: null,
  rot: 0, // grados totales (90·k + fino)
  img: null, // lienzo de trabajo rotado
  view: { scale: 1, ox: 0, oy: 0 },
  mode: 'pan',
  calH: null, calV: null, cal: null, calErr: null,
  meas: [], rr: { lead: 'II', points: [] },
  pending: null, // primer punto pendiente
  sel: null, // {ref:'meas'|'calH'|'calV'|'rr', id, end}
  drag: null, pointers: new Map(), pinch: null, rect: null, loupe: null,
};

// ---------- utilidades de interfaz ----------
let toastTimer;
function toast(msg, err = false) {
  const t = $('toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, err ? 5000 : 2500);
}
const hint = s => $('hint').textContent = s;
const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { console.warn(e); toast(e.message || String(e), true); } };
function fillSelect(sel, items, value) { sel.replaceChildren(...items.map(([v, l]) => new Option(l, v))); if (value !== undefined) sel.value = value; }

// ---------- carga de archivos ----------
async function sha256(buf) {
  if (!crypto.subtle) return null;
  const h = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(h), x => x.toString(16).padStart(2, '0')).join('');
}
let pdfjsPromise = null;
function loadPdfJs() {
  if (!pdfjsPromise) pdfjsPromise = import('./vendor/pdf.mjs').then(m => { m.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.mjs', import.meta.url).href; return m; });
  return pdfjsPromise;
}
function canvasFrom(source, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(source, 0, 0, w, h); return c;
}
async function openFile(file) {
  if (!file) throw new Error('Seleccione un archivo');
  if (file.size > MAX_FILE) throw new Error('Archivo mayor de 40 MB');
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 5));
  const isPdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46; // %PDF
  const hash = await sha256(buf);
  resetAll();
  S.file = { name: file.name, size: file.size, type: isPdf ? 'pdf' : (file.type || 'image'), sha256: hash, page: 1, pageCount: 1 };
  if (isPdf) {
    const pdfjs = await loadPdfJs();
    if (S.pdf) { try { await S.pdf.destroy(); } catch {} }
    S.pdf = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, enableXfa: false, disableFontFace: false }).promise;
    S.file.pageCount = S.pdf.numPages;
    $('page').max = S.pdf.numPages; $('page').value = 1; $('pageCount').textContent = `de ${S.pdf.numPages}`;
    $('pdfRow').hidden = S.pdf.numPages < 2;
    await renderPdfPage(1);
  } else {
    if (S.pdf) { try { await S.pdf.destroy(); } catch {} S.pdf = null; }
    $('pdfRow').hidden = true;
    let bmp;
    try { bmp = await createImageBitmap(new Blob([buf], { type: file.type || 'image/png' }), { imageOrientation: 'from-image' }); }
    catch { throw new Error('No se pudo leer la imagen (use PNG o JPEG)'); }
    let { width: w, height: h } = bmp; const k = Math.min(1, Math.sqrt(MAX_PIXELS / (w * h)));
    S.src = canvasFrom(bmp, Math.round(w * k), Math.round(h * k)); bmp.close?.();
    if (k < 1) toast('Imagen reducida para respetar el límite de memoria del navegador');
  }
  afterSourceChange();
  hint('ECG abierto localmente. Enderece si es necesario y calibre con ↔ y ↕.');
}
async function renderPdfPage(n) {
  if (!S.pdf) return;
  n = Math.max(1, Math.min(S.pdf.numPages, Math.round(n) || 1));
  const page = await S.pdf.getPage(n);
  const v1 = page.getViewport({ scale: 1 });
  let scale = 300 / 72; // 300 ppp
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (v1.width * v1.height)), 6000 / Math.max(v1.width, v1.height));
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: g, viewport: vp }).promise;
  page.cleanup();
  const changed = S.file.page !== n;
  S.file.page = n; S.src = c;
  if (changed) { clearMarks(); }
}
function afterSourceChange() {
  rebuildWorking(); $('empty').hidden = true; fitView(); updateAll();
  const f = S.file;
  $('fileInfo').textContent = f ? `${f.name} · ${(f.size / 1024).toFixed(0)} KB · ${S.img.width}×${S.img.height} px${f.type === 'pdf' ? ` · página ${f.page}/${f.pageCount}` : ''}` : '';
}
function resetAll() { S.rot = 0; $('fine').value = 0; clearMarks(); }
function clearMarks() { S.calH = S.calV = S.cal = null; S.meas = []; S.rr.points = []; S.pending = null; S.sel = null; }

// ---------- rotación ----------
function rebuildWorking() {
  const w = S.src.width, h = S.src.height, { W, H } = rotatedSize(w, h, S.rot);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.translate(W / 2, H / 2); g.rotate(S.rot * Math.PI / 180); g.drawImage(S.src, -w / 2, -h / 2);
  S.img = c;
}
function allPoints() {
  const out = [];
  for (const seg of [S.calH, S.calV]) if (seg) out.push(seg.a, seg.b);
  for (const m of S.meas) out.push(m.a, m.b);
  out.push(...S.rr.points); if (S.pending) out.push(S.pending.p);
  return out;
}
function setRotation(deg) {
  if (!S.src) return;
  const w = S.src.width, h = S.src.height, old = S.rot, o = rotatedSize(w, h, old);
  deg = Math.round(deg * 10) / 10;
  const n = rotatedSize(w, h, deg);
  for (const p of allPoints()) {
    const q = rotatePoint(p, -old, o.W, o.H, w, h), r = rotatePoint(q, deg, w, h, n.W, n.H); p.x = r.x; p.y = r.y;
  }
  // centrar la vista sobre el mismo punto
  const cx = (stage.clientWidth / 2 - S.view.ox) / S.view.scale, cy = (stage.clientHeight / 2 - S.view.oy) / S.view.scale;
  const c0 = rotatePoint(rotatePoint({ x: cx, y: cy }, -old, o.W, o.H, w, h), deg, w, h, n.W, n.H);
  S.rot = deg; rebuildWorking();
  S.view.ox = stage.clientWidth / 2 - c0.x * S.view.scale; S.view.oy = stage.clientHeight / 2 - c0.y * S.view.scale;
  const fine = ((deg % 90) + 90 + 45) % 90 - 45; $('fine').value = fine; $('fineOut').textContent = fmt(fine, 1) + '°';
  updateAll();
}

// ---------- vista ----------
const toScreen = p => ({ x: p.x * S.view.scale + S.view.ox, y: p.y * S.view.scale + S.view.oy });
const toImage = p => ({ x: (p.x - S.view.ox) / S.view.scale, y: (p.y - S.view.oy) / S.view.scale });
function fitView() {
  if (!S.img) return;
  const W = stage.clientWidth, H = stage.clientHeight, k = Math.min(W / S.img.width, H / S.img.height) * 0.98;
  S.view = { scale: k, ox: (W - S.img.width * k) / 2, oy: (H - S.img.height * k) / 2 }; draw();
}
function zoomAt(sx, sy, factor) {
  const v = S.view, ns = Math.min(40, Math.max(0.03, v.scale * factor)), f = ns / v.scale;
  v.ox = sx - (sx - v.ox) * f; v.oy = sy - (sy - v.oy) * f; v.scale = ns; draw();
}
function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1, W = stage.clientWidth, H = stage.clientHeight;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); draw();
}

// ---------- dibujo ----------
function draw() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
  $('zoomLabel').textContent = Math.round(S.view.scale * 100) + ' %';
  if (!S.img) return;
  ctx.setTransform(dpr * S.view.scale, 0, 0, dpr * S.view.scale, dpr * S.view.ox, dpr * S.view.oy);
  ctx.imageSmoothingEnabled = S.view.scale < 3;
  ctx.drawImage(S.img, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOverlay(ctx, toScreen, 1);
  if (S.rect) { ctx.strokeStyle = COLORS.sel; ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5; const r = S.rect; ctx.strokeRect(Math.min(r.x0, r.x1), Math.min(r.y0, r.y1), Math.abs(r.x1 - r.x0), Math.abs(r.y1 - r.y0)); ctx.setLineDash([]); }
  if (S.loupe) drawLoupe();
}
function label(g, text, x, y, color, k) {
  g.font = `${12 * k}px system-ui,sans-serif`; const w = g.measureText(text).width;
  g.fillStyle = 'rgba(255,255,255,.88)'; g.fillRect(x - 2 * k, y - 12 * k, w + 4 * k, 15 * k);
  g.fillStyle = color; g.fillText(text, x, y);
}
function handle(g, s, color, selected, k) {
  g.beginPath(); g.arc(s.x, s.y, (selected ? 7 : 5) * k, 0, 7); g.fillStyle = selected ? COLORS.sel : '#fff'; g.fill();
  g.lineWidth = 2 * k; g.strokeStyle = color; g.stroke();
  g.beginPath(); g.moveTo(s.x - 2 * k, s.y); g.lineTo(s.x + 2 * k, s.y); g.moveTo(s.x, s.y - 2 * k); g.lineTo(s.x, s.y + 2 * k); g.lineWidth = 1 * k; g.stroke();
}
/** Dibuja cursores. T convierte coordenadas de imagen al espacio de dibujo; k escala grosores. */
function drawOverlay(g, T, k) {
  const isSel = (ref, id, end) => S.sel && S.sel.ref === ref && S.sel.id === id && (end === undefined || S.sel.end === end);
  g.lineCap = 'round';
  for (const key of ['calH', 'calV']) {
    const seg = S[key]; if (!seg) continue;
    const a = T(seg.a), b = T(seg.b); g.strokeStyle = COLORS[key]; g.lineWidth = 2 * k; g.setLineDash([6 * k, 4 * k]);
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); g.setLineDash([]);
    label(g, `${key === 'calH' ? 'H' : 'V'} ${fmt(key === 'calH' ? +$('hMm').value : +$('vMm').value, 1)} mm`, (a.x + b.x) / 2 + 6 * k, (a.y + b.y) / 2 - 6 * k, COLORS[key], k);
    handle(g, a, COLORS[key], isSel(key, key, 'a'), k); handle(g, b, COLORS[key], isSel(key, key, 'b'), k);
  }
  S.meas.forEach((m, i) => {
    const t = TYPES[m.type].kind, col = isSel('meas', m.id) ? COLORS.sel : COLORS[t];
    const a = T(m.a), b = T(m.b); g.strokeStyle = col; g.lineWidth = 2 * k;
    g.beginPath();
    if (t === 't') { // calibrador horizontal
      const y = a.y; g.moveTo(a.x, a.y - 14 * k); g.lineTo(a.x, a.y + 14 * k); g.moveTo(b.x, b.y - 14 * k); g.lineTo(b.x, b.y + 14 * k);
      g.moveTo(a.x, y); g.lineTo(b.x, y); g.stroke();
      g.setLineDash([3 * k, 3 * k]); g.beginPath(); g.moveTo(b.x, y); g.lineTo(b.x, b.y); g.stroke(); g.setLineDash([]);
    } else { // calibrador vertical
      g.moveTo(a.x - 14 * k, a.y); g.lineTo(a.x + 14 * k, a.y); g.moveTo(b.x - 14 * k, b.y); g.lineTo(b.x + 14 * k, b.y);
      g.moveTo(a.x, a.y); g.lineTo(a.x, b.y); g.stroke();
    }
    const v = valueOf(m);
    // etiquetas escalonadas para que no se solapen mediciones que comparten región
    const lx = t === 't' ? Math.min(a.x, b.x) : Math.max(a.x, b.x) + 6 * k, ly = Math.min(a.y, b.y) - (18 + 15 * (i % 4)) * k;
    label(g, `${i + 1}·${shortName(m)} ${v ? fmt(v.value, v.unit === 'ms' ? 0 : 2) + ' ' + v.unit : ''}`, lx, ly, col, k);
    handle(g, a, col, isSel('meas', m.id, 'a'), k); handle(g, b, col, isSel('meas', m.id, 'b'), k);
  });
  const rp = [...S.rr.points].sort((p, q) => p.x - q.x);
  if (rp.length) {
    const ys = T(rp[0]).y; g.strokeStyle = COLORS.rr; g.lineWidth = 1.5 * k;
    rp.forEach((p, i) => {
      const s = T(p);
      if (i) { const s0 = T(rp[i - 1]); g.beginPath(); g.moveTo(s0.x, s0.y); g.lineTo(s.x, s.y); g.stroke();
        if (S.cal) label(g, fmt((p.x - rp[i - 1].x) * S.cal.msPerPx, 0), (s0.x + s.x) / 2 - 10 * k, Math.min(s0.y, s.y) - 10 * k, COLORS.rr, k); }
    });
    rp.forEach(p => handle(g, T(p), COLORS.rr, S.sel && S.sel.ref === 'rr' && S.sel.id === p.id, k));
    void ys;
  }
  if (S.pending) { const s = T(S.pending.p); handle(g, s, COLORS.sel, true, k); }
}
function drawLoupe() {
  const L = S.loupe, R = 70, Z = 4, sx = L.sx, sy = L.sy;
  const cx = sx < stage.clientWidth / 2 ? stage.clientWidth - R - 12 : R + 12, cy = R + 12;
  const p = toImage({ x: sx, y: sy }), scale = S.view.scale * Z;
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); ctx.clip();
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * (cx - p.x * scale), dpr * (cy - p.y * scale));
  ctx.imageSmoothingEnabled = false; ctx.drawImage(S.img, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOverlay(ctx, q => ({ x: cx + (q.x - p.x) * scale, y: cy + (q.y - p.y) * scale }), 1);
  ctx.restore();
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.lineWidth = 2; ctx.strokeStyle = '#0f3442'; ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx - 10, cy); ctx.lineTo(cx + 10, cy); ctx.moveTo(cx, cy - 10); ctx.lineTo(cx, cy + 10); ctx.strokeStyle = COLORS.sel; ctx.lineWidth = 1; ctx.stroke();
}

// ---------- calibración y valores ----------
function recalibrate() {
  S.cal = null; S.calErr = null;
  if (S.calH && S.calV) {
    try { S.cal = calibrate(S.calH, S.calV, +$('hMm').value, +$('vMm').value, +$('speed').value, +$('gain').value); }
    catch (e) { S.calErr = e.message; }
  }
}
function valueOf(m) {
  if (!S.cal) return null;
  const r = measurePair(m.a, m.b, S.cal);
  return TYPES[m.type].kind === 't' ? { value: r.ms, unit: 'ms' } : { value: r.mV, unit: 'mV', mm10: r.mV * 10 };
}
const shortName = m => ({ P_A: 'P amp', T_A: 'T amp', TI: 'Int', A: 'Amp' }[m.type] || m.type) + (m.lead ? ' ' + m.lead : '');

// ---------- interacción con el puntero ----------
function screenPos(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function hitTest(s, coarse) {
  const R = coarse ? 24 : 12; let best = null, bd = R;
  const test = (p, ref, id, end) => { const q = toScreen(p), d = Math.hypot(q.x - s.x, q.y - s.y); if (d < bd) { bd = d; best = { ref, id, end, p }; } };
  for (const key of ['calH', 'calV']) if (S[key]) { test(S[key].a, key, key, 'a'); test(S[key].b, key, key, 'b'); }
  for (const m of S.meas) { test(m.a, 'meas', m.id, 'a'); test(m.b, 'meas', m.id, 'b'); }
  for (const p of S.rr.points) test(p, 'rr', p.id, 'p');
  return best;
}
function pointOfSel(sel = S.sel) {
  if (!sel) return null;
  if (sel.ref === 'calH' || sel.ref === 'calV') return S[sel.ref]?.[sel.end];
  if (sel.ref === 'meas') return S.meas.find(m => m.id === sel.id)?.[sel.end];
  if (sel.ref === 'rr') return S.rr.points.find(p => p.id === sel.id);
}
canvas.addEventListener('pointerdown', e => {
  if (!S.img) return;
  canvas.setPointerCapture(e.pointerId);
  const s = screenPos(e); S.pointers.set(e.pointerId, s);
  if (S.pointers.size === 2) { // pellizco
    const [p1, p2] = [...S.pointers.values()];
    S.pinch = { d: Math.hypot(p2.x - p1.x, p2.y - p1.y), cx: (p1.x + p2.x) / 2, cy: (p1.y + p2.y) / 2 };
    S.drag = null; S.rect = null; S.loupe = null; return;
  }
  const coarse = e.pointerType === 'touch' || e.pointerType === 'pen';
  const hit = S.mode !== 'zoomrect' ? hitTest(s, coarse) : null;
  if (hit) {
    S.sel = { ref: hit.ref, id: hit.id, end: hit.end };
    const ip = toImage(s); S.drag = { kind: 'handle', dx: hit.p.x - ip.x, dy: hit.p.y - ip.y, sx: s.x, sy: s.y, moved: false, touch: coarse, tapAt: ip };
    updateAll(); return;
  }
  if (S.mode === 'zoomrect') { S.rect = { x0: s.x, y0: s.y, x1: s.x, y1: s.y }; S.drag = { kind: 'rect' }; return; }
  S.drag = { kind: 'pan', sx: s.x, sy: s.y, ox: S.view.ox, oy: S.view.oy, moved: false };
});
canvas.addEventListener('pointermove', e => {
  if (!S.pointers.has(e.pointerId)) return;
  const s = screenPos(e); S.pointers.set(e.pointerId, s);
  if (S.pinch && S.pointers.size >= 2) {
    const [p1, p2] = [...S.pointers.values()], d = Math.hypot(p2.x - p1.x, p2.y - p1.y), cx = (p1.x + p2.x) / 2, cy = (p1.y + p2.y) / 2;
    S.view.ox += cx - S.pinch.cx; S.view.oy += cy - S.pinch.cy; zoomAt(cx, cy, d / S.pinch.d);
    S.pinch = { d, cx, cy }; return;
  }
  const D = S.drag; if (!D) return;
  if (D.kind === 'handle') {
    const p = pointOfSel(); if (!p) return;
    if (!D.moved && Math.hypot(s.x - D.sx, s.y - D.sy) < (D.touch ? 6 : 3)) return; // umbral: un toque no mueve el punto
    const ip = toImage(s); p.x = ip.x + D.dx; p.y = ip.y + D.dy; D.moved = true;
    S.loupe = D.touch ? { sx: toScreen(p).x, sy: toScreen(p).y } : null;
    if (S.sel.ref.startsWith('cal')) recalibrate();
    draw(); scheduleUpdate(); return;
  }
  if (D.kind === 'rect') { S.rect.x1 = s.x; S.rect.y1 = s.y; draw(); return; }
  if (D.kind === 'pan') {
    if (Math.hypot(s.x - D.sx, s.y - D.sy) > 6) D.moved = true;
    if (D.moved) { S.view.ox = D.ox + s.x - D.sx; S.view.oy = D.oy + s.y - D.sy; draw(); }
  }
});
function endPointer(e) {
  if (!S.pointers.has(e.pointerId)) return;
  const s = screenPos(e); S.pointers.delete(e.pointerId);
  if (S.pinch) { if (S.pointers.size < 2) S.pinch = null; S.drag = null; return; }
  const D = S.drag; S.drag = null; S.loupe = null;
  if (!D) return;
  if (D.kind === 'handle') {
    // Un toque sin desplazamiento sobre un punto existente en un modo de marcado coloca un punto nuevo
    // (p. ej. el inicio del QRS compartido por QRS y QT); en modo Mover solo lo selecciona.
    if (!D.moved && e.type === 'pointerup' && S.mode !== 'pan') tap(toImage(s));
    else { updateAll(); if (D.moved && S.sel?.ref === 'meas') { const m = S.meas.find(x => x.id === S.sel.id), v = m && valueOf(m); if (v) hint(`#${S.meas.indexOf(m) + 1} ${TYPES[m.type].label} ${m.lead}: ${fmt(v.value, v.unit === 'ms' ? 0 : 2)} ${v.unit}`); } }
    return;
  }
  if (D.kind === 'rect') {
    const r = S.rect; S.rect = null;
    const w = Math.abs(r.x1 - r.x0), h = Math.abs(r.y1 - r.y0);
    if (w > 10 && h > 10) {
      const p = toImage({ x: Math.min(r.x0, r.x1), y: Math.min(r.y0, r.y1) }), q = toImage({ x: Math.max(r.x0, r.x1), y: Math.max(r.y0, r.y1) });
      const W = stage.clientWidth, H = stage.clientHeight, k = Math.min(40, Math.min(W / (q.x - p.x), H / (q.y - p.y)));
      S.view = { scale: k, ox: (W - (q.x - p.x) * k) / 2 - p.x * k, oy: (H - (q.y - p.y) * k) / 2 - p.y * k };
    }
    draw(); return;
  }
  if (D.kind === 'pan' && !D.moved && e.type === 'pointerup') tap(toImage(s));
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('wheel', e => { if (!S.img) return; e.preventDefault(); const s = screenPos(e); zoomAt(s.x, s.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))); }, { passive: false });

function tap(p) {
  if (p.x < 0 || p.y < 0 || p.x > S.img.width || p.y > S.img.height) { toast('Fuera de la imagen', true); return; }
  const m = S.mode;
  if (m === 'pan') { if (S.sel) { S.sel = null; updateAll(); } return; }
  if (m === 'rhythm') {
    const pt = { x: p.x, y: p.y, id: uid() }; S.rr.points.push(pt); S.sel = { ref: 'rr', id: pt.id, end: 'p' };
    showTab('rr'); updateAll(); hint(`Ritmo: ${S.rr.points.length} complejos marcados.`); return;
  }
  if (!S.pending) { S.pending = { p: { ...p }, mode: m }; draw(); hint('Marque el segundo punto.'); return; }
  const a = S.pending.p, b = { ...p }; S.pending = null;
  if (m === 'calH' || m === 'calV') {
    S[m] = { a, b }; S.sel = { ref: m, id: m, end: 'b' }; recalibrate(); showTab('cal');
    if (m === 'calH' && !S.calV) { setMode('calV'); hint('Ahora marque dos puntos verticales de la cuadrícula.'); }
    else if (S.cal) { setMode('measure'); hint('Calibración lista. Elija parámetro, derivación y latido y marque dos puntos.'); }
  } else if (m === 'measure') {
    if (!S.cal) { toast('Calibre primero los ejes horizontal y vertical', true); updateAll(); return; }
    const mm = { id: uid(), type: $('mType').value, lead: $('mLead').value, beat: +$('mBeat').value || 1, a, b };
    S.meas.push(mm); S.sel = { ref: 'meas', id: mm.id, end: 'b' }; showTab('meas');
    const v = valueOf(mm); hint(`${TYPES[mm.type].label} ${mm.lead}: ${fmt(v.value, v.unit === 'ms' ? 0 : 2)} ${v.unit}. Arrastre los puntos para corregir.`);
  }
  updateAll();
}

function setMode(m) {
  S.mode = m; S.pending = null; stage.dataset.mode = m;
  for (const b of document.querySelectorAll('#modes button')) b.setAttribute('aria-pressed', b.dataset.mode === m);
  const msg = { pan: 'Arrastre para desplazar; pellizque o use la rueda para ampliar. Toque un punto para seleccionarlo.', zoomrect: 'Arrastre un rectángulo sobre la región que quiere ampliar.',
    calH: 'Calibración horizontal: marque dos puntos de la cuadrícula separados por la distancia indicada.', calV: 'Calibración vertical: marque dos puntos de la cuadrícula separados por la distancia indicada.',
    measure: 'Medición: marque dos puntos.', rhythm: 'Ritmo: marque complejos QRS sucesivos.' }[m];
  hint(msg); draw();
}

// ---------- paneles ----------
function showTab(t) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b.dataset.tab === t);
  for (const el of document.querySelectorAll('.tab')) el.hidden = el.id !== 'tab-' + t;
}
let upd = 0;
function scheduleUpdate() { if (!upd) upd = requestAnimationFrame(() => { upd = 0; updatePanels(); }); }
function updateAll() { recalibrate(); draw(); updatePanels(); }

function updatePanels() {
  // calibración
  const cs = $('calStatus'), cw = $('calWarn');
  if (S.cal) {
    const c = S.cal; cs.className = 'box ok';
    cs.innerHTML = `Calibrado: <b>${fmt(c.pxPerMmX, 2)}</b> px/mm (H) · <b>${fmt(c.pxPerMmY, 2)}</b> px/mm (V)<br>${fmt(c.speed, 1)} mm/s · ${fmt(c.gain, 0)} mm/mV → 1 px = ${fmt(c.msPerPx, 2)} ms · ${fmt(c.mvPerPx * 1000, 1)} µV`;
    cw.replaceChildren(...c.warnings.map(w => Object.assign(document.createElement('div'), { className: 'alert', textContent: '⚠ ' + w })));
  } else {
    cs.className = 'box'; cs.textContent = S.calErr || `Sin calibración. Horizontal: ${S.calH ? '✓' : 'pendiente'} · Vertical: ${S.calV ? '✓' : 'pendiente'}`;
    cw.replaceChildren();
  }
  // selección
  const sb = $('selBox'), p = pointOfSel();
  sb.hidden = !p;
  if (p) {
    let t = '';
    if (S.sel.ref === 'meas') { const m = S.meas.find(x => x.id === S.sel.id); const v = valueOf(m); t = `#${S.meas.indexOf(m) + 1} ${TYPES[m.type].label} ${m.lead}, latido ${m.beat}${v ? ` = ${fmt(v.value, v.unit === 'ms' ? 0 : 2)} ${v.unit}` : ''} (extremo ${S.sel.end === 'a' ? '1' : '2'})`; }
    else if (S.sel.ref === 'rr') t = 'Punto de la tira de ritmo';
    else t = `Segmento de calibración ${S.sel.ref === 'calH' ? 'horizontal' : 'vertical'} (extremo ${S.sel.end === 'a' ? '1' : '2'})`;
    $('selText').textContent = t; $('selOther').hidden = S.sel.ref === 'rr';
  }
  renderMeasTable(); renderQT(); renderLVH(); renderRhythm();
  $('reportPreview').textContent = buildReport();
}
function renderMeasTable() {
  const tb = $('measTable').tBodies[0]; tb.replaceChildren();
  S.meas.forEach((m, i) => {
    const tr = document.createElement('tr'); if (S.sel?.ref === 'meas' && S.sel.id === m.id) tr.className = 'selected';
    const v = valueOf(m);
    const typeSel = document.createElement('select'); fillSelect(typeSel, Object.keys(TYPES).map(k => [k, shortName({ type: k })]), m.type); typeSel.title = TYPES[m.type].label;
    typeSel.onchange = () => { m.type = typeSel.value; updateAll(); };
    const leadSel = document.createElement('select'); fillSelect(leadSel, LEADS.map(l => [l, l]), m.lead);
    leadSel.onchange = () => { m.lead = leadSel.value; updateAll(); };
    const beat = Object.assign(document.createElement('input'), { type: 'number', min: 1, value: m.beat, inputMode: 'numeric' }); beat.style.width = '52px';
    beat.onchange = () => { m.beat = Math.max(1, +beat.value || 1); updateAll(); };
    const go = Object.assign(document.createElement('button'), { textContent: 'Ver', title: 'Seleccionar y centrar' });
    go.onclick = () => { S.sel = { ref: 'meas', id: m.id, end: 'b' }; centerOn(m.a, m.b); updateAll(); };
    const del = Object.assign(document.createElement('button'), { textContent: '✕', className: 'danger', title: 'Eliminar' });
    del.onclick = () => { S.meas = S.meas.filter(x => x !== m); if (S.sel?.id === m.id) S.sel = null; updateAll(); };
    const cells = [String(i + 1), typeSel, leadSel, beat, v ? `${fmt(v.value, v.unit === 'ms' ? 0 : 2)} ${v.unit}` : 'sin calibrar', [go, del]];
    for (const c of cells) { const td = document.createElement('td'); if (Array.isArray(c)) td.append(...c); else if (typeof c === 'string') td.textContent = c; else td.append(c); tr.append(td); }
    tr.children[4].className = 'num'; tb.append(tr);
  });
  if (!S.meas.length) { const tr = tb.insertRow(); const td = tr.insertCell(); td.colSpan = 6; td.className = 'muted'; td.textContent = 'Sin mediciones.'; }
}
function centerOn(a, b) {
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2, W = stage.clientWidth, H = stage.clientHeight;
  const k = Math.max(S.view.scale, Math.min(8, 0.4 * Math.min(W / (Math.abs(b.x - a.x) + 40), H / (Math.abs(b.y - a.y) + 40))));
  S.view = { scale: k, ox: W / 2 - cx * k, oy: H / 2 - cy * k };
}

// agregados
function meanOf(type, lead) {
  const vals = S.meas.filter(m => m.type === type && (!lead || m.lead === lead)).map(valueOf).filter(Boolean).map(v => v.value);
  return { value: mean(vals), n: vals.length };
}
function rhythmStats() {
  if (!S.cal || S.rr.points.length < 3) return null;
  const rr = rrFromPoints(S.rr.points, S.cal); try { return { rr, ...rhythm(rr) }; } catch { return null; }
}
function qtInputs() {
  const lead = $('qtLead').value || null;
  const QTa = meanOf('QT', lead), QRSa = meanOf('QRS', lead), RRm = meanOf('RR', null), rs = rhythmStats();
  let RRa = { value: null, n: 0, src: '' }; const src = $('rrSource').value;
  if ((src === 'auto' || src === 'rhythm') && rs) RRa = { value: rs.RR_mean, n: rs.n, src: 'tira de ritmo' };
  if ((src === 'meas' || (src === 'auto' && !rs)) && RRm.n) RRa = { ...RRm, src: 'mediciones RR' };
  const ov = id => { const v = $(id).value.trim(); return v === '' ? null : Number(v.replace(',', '.')); };
  return {
    QT: ov('qtQT') ?? QTa.value, QRS: ov('qtQRS') ?? QRSa.value, RR: ov('qtRR') ?? RRa.value,
    auto: { QT: QTa, QRS: QRSa, RR: RRa }, manual: { QT: ov('qtQT') !== null, QRS: ov('qtQRS') !== null, RR: ov('qtRR') !== null }, lead,
  };
}
let lastQT = null, lastLVH = null, lastAmp = null, lastRhythm = null;
function renderQT() {
  const I = qtInputs();
  $('qtQT').placeholder = I.auto.QT.n ? `auto ${fmt(I.auto.QT.value, 0)} (n=${I.auto.QT.n})` : 'sin medición';
  $('qtQRS').placeholder = I.auto.QRS.n ? `auto ${fmt(I.auto.QRS.value, 0)} (n=${I.auto.QRS.n})` : 'sin medición';
  $('qtRR').placeholder = I.auto.RR.n ? `auto ${fmt(I.auto.RR.value, 0)} (${I.auto.RR.src})` : 'sin medición';
  const out = $('qtOut'); lastQT = null;
  if (!Number.isFinite(I.QT) || !Number.isFinite(I.RR)) { out.innerHTML = '<div class="box">Se necesitan QT y RR (mida QT y RR o marque una tira de ritmo).</div>'; return; }
  try {
    const q = qtModule(I.QT, Number.isFinite(I.QRS) ? I.QRS : null, I.RR); lastQT = { inputs: I, result: q };
    const rows = [['FC', q.HR, 'lpm', '60 000 / RR'], ['QTc Bazett', q.QTc_Bazett, 'ms', 'QT / √RR'], ['QTc Fridericia', q.QTc_Fridericia, 'ms', 'QT / ∛RR'],
      ['QTc Framingham', q.QTc_Framingham, 'ms', 'QT + 154·(1 − RR)'], ['QTc Hodges', q.QTc_Hodges, 'ms', 'QT + 1,75·(FC − 60)']];
    if (q.JT !== undefined) rows.push(['JT', q.JT, 'ms', 'QT − QRS'], ['JTc Bazett', q.JTc_Bazett, 'ms', 'JT / √RR'], ['JTc Fridericia', q.JTc_Fridericia, 'ms', 'JT / ∛RR']);
    out.innerHTML = `<div class="small muted">QT ${fmt(I.QT, 0)} ms${I.manual.QT ? ' (manual)' : ''} · QRS ${fmt(I.QRS, 0)} ms${I.manual.QRS ? ' (manual)' : ''} · RR ${fmt(I.RR, 0)} ms${I.manual.RR ? ' (manual)' : ' · ' + I.auto.RR.src}</div>`
      + table(['Parámetro', 'Valor', 'Fórmula'], rows.map(r => [r[0], `${fmt(r[1], 0)} ${r[2]}`, r[3]]))
      + (q.HR < 50 || q.HR > 100 ? '<div class="alert">FC fuera de 50–100 lpm: las correcciones divergen; compare varias fórmulas (Bazett sobrecorrige a FC altas).</div>' : '');
  } catch (e) { out.innerHTML = `<div class="alert">${e.message}</div>`; }
}
function amplitudes() {
  const amp = {}, src = {}; let sMax = null;
  for (const type of ['R', 'S']) for (const lead of LEADS) {
    const r = meanOf(type, lead); if (r.n) { amp[`${type}_${lead}`] = r.value; src[`${type}_${lead}`] = r.n; }
  }
  for (const lead of LEADS) { const v = amp['S_' + lead]; if (v !== undefined && (!sMax || v > sMax.mV)) sMax = { lead, mV: v }; }
  return { amp, src, sMax };
}
function renderLVH() {
  const { amp, src, sMax } = amplitudes(); lastAmp = { amp, n: src, sMax };
  const keys = Object.keys(amp);
  $('ampOut').innerHTML = keys.length ? table(['Amplitud', 'mV', 'mm (10 mm/mV)', 'n'], keys.map(k => [k.replace('_', ' '), fmt(amp[k], 2), fmt(amp[k] * 10, 1), String(src[k])]))
    : '<div class="box">Sin amplitudes R/S medidas.</div>';
  const qrs = qtInputs().QRS, sex = $('sex').value;
  const L = lvhModule(amp, { sex, qrs: Number.isFinite(qrs) ? qrs : null, femaleAdd: +$('femaleAdd').value, sMax });
  lastLVH = { sex, femaleAdd: +$('femaleAdd').value, qrs, result: L };
  const need = { sokolow: 'S V1 y R V5/V6', cornell: 'R aVL y S V3', cornellProduct: 'R aVL, S V3 y QRS', raVL: 'R aVL', peguero: 'S V4 y S en el resto de derivaciones', lewis: 'R y S en I y III' };
  const rows = Object.keys(need).map(k => L[k] ? [L[k].name, L[k].formula, `${fmt(L[k].value, L[k].unit === 'mm·ms' ? 0 : 1)} ${L[k].unit}`, L[k].threshold, L[k].met ? '<span class="met">supera umbral</span>' : 'no supera']
    : [k === 'cornellProduct' ? 'Producto de Cornell' : ({ sokolow: 'Sokolow-Lyon', cornell: 'Voltaje de Cornell', raVL: 'R en aVL', peguero: 'Peguero-Lo Presti', lewis: 'Índice de Lewis' }[k]), '—', '—', '—', `<span class="muted">falta ${need[k]}</span>`]);
  $('lvhOut').innerHTML = table(['Índice', 'Fórmula', 'Valor', 'Umbral publicado', 'Comparación'], rows, true)
    + (L.peguero ? `<p class="small muted">${L.peguero.note}</p>` : '');
}
function renderRhythm() {
  const rs = rhythmStats(); lastRhythm = rs ? { lead: S.rr.lead, ...rs } : null;
  const out = $('rrOut'), plot = $('rrPlot');
  if (!rs) { out.innerHTML = `<div class="box">${S.cal ? `${S.rr.points.length} complejos marcados (mínimo 3).` : 'Calibre primero la imagen.'}</div>`; plot.replaceChildren(); return; }
  out.innerHTML = table(['Parámetro', 'Valor'], [
    ['Complejos / intervalos', `${rs.n + 1} / ${rs.n}`], ['RR medio', `${fmt(rs.RR_mean, 0)} ms`], ['RR mín – máx', `${fmt(rs.RR_min, 0)} – ${fmt(rs.RR_max, 0)} ms`],
    ['FC media', `${fmt(rs.HR_mean, 1)} lpm`], ['FC mín – máx', `${fmt(rs.HR_min, 1)} – ${fmt(rs.HR_max, 1)} lpm`],
    ['DE de RR', `${fmt(rs.SDRR, 1)} ms`], ['Coeficiente de variación', `${fmt(rs.CV_pct, 1)} %`], ['RMSSD (descriptivo)', `${fmt(rs.RMSSD, 1)} ms`]])
    + '<details><summary>RR individuales</summary>' + table(['#', 'RR (ms)', 'FC (lpm)'], rs.rr.map((r, i) => [String(i + 1), fmt(r, 0), fmt(60000 / r, 1)])) + '</details>';
  plot.replaceChildren(rrSvg(rs.rr));
}
function rrSvg(rr) {
  const W = 360, H = 150, P = { l: 44, r: 10, t: 10, b: 26 }, ns = 'http://www.w3.org/2000/svg';
  const lo = Math.min(...rr), hi = Math.max(...rr), pad = Math.max(20, (hi - lo) * 0.15), y0 = lo - pad, y1 = hi + pad;
  const X = i => P.l + (rr.length === 1 ? 0 : i * (W - P.l - P.r) / (rr.length - 1)), Y = v => P.t + (1 - (v - y0) / (y1 - y0)) * (H - P.t - P.b);
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', '100%'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Tacograma RR');
  const el = (n, a, t) => { const e = document.createElementNS(ns, n); for (const k in a) e.setAttribute(k, a[k]); if (t) e.textContent = t; svg.append(e); return e; };
  for (const v of [y0, (y0 + y1) / 2, y1]) { el('line', { x1: P.l, x2: W - P.r, y1: Y(v), y2: Y(v), stroke: '#e3eaed' }); el('text', { x: P.l - 4, y: Y(v) + 4, 'text-anchor': 'end', 'font-size': 10, fill: '#5b7179' }, fmt(v, 0)); }
  el('text', { x: W / 2, y: H - 6, 'text-anchor': 'middle', 'font-size': 10, fill: '#5b7179' }, 'Intervalo nº  ·  RR (ms)');
  el('polyline', { points: rr.map((v, i) => `${X(i)},${Y(v)}`).join(' '), fill: 'none', stroke: COLORS.rr, 'stroke-width': 2 });
  rr.forEach((v, i) => el('circle', { cx: X(i), cy: Y(v), r: 3.5, fill: '#fff', stroke: COLORS.rr, 'stroke-width': 2 }));
  return svg;
}
function table(head, rows, html = false) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<div class="tablewrap"><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td${i ? ' class="num"' : ''}>${html ? c : esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

// ---------- exportación ----------
function session() {
  const c = S.cal;
  return {
    app: 'ECG Measurement Tool', version: VERSION, exported_at: new Date().toISOString(),
    disclaimer: 'Prototipo experimental no validado clínicamente. Sin diagnóstico.',
    file: S.file && { name: S.file.name, sha256: S.file.sha256, type: S.file.type, page: S.file.page, page_count: S.file.pageCount },
    image: S.img && { working_width: S.img.width, working_height: S.img.height, source_width: S.src.width, source_height: S.src.height, rotation_deg: S.rot, coordinates: 'píxeles de la imagen de trabajo (tras rotación)' },
    calibration: { horizontal_segment: S.calH, vertical_segment: S.calV, horizontal_mm: +$('hMm').value, vertical_mm: +$('vMm').value, speed_mm_s: +$('speed').value, gain_mm_mV: +$('gain').value,
      px_per_mm_x: c?.pxPerMmX ?? null, px_per_mm_y: c?.pxPerMmY ?? null, ms_per_px: c?.msPerPx ?? null, mV_per_px: c?.mvPerPx ?? null, warnings: c?.warnings ?? [] },
    measurements: S.meas.map((m, i) => { const v = valueOf(m); return { n: i + 1, id: m.id, type: m.type, label: TYPES[m.type].label, lead: m.lead, beat: m.beat, a: m.a, b: m.b, value: v?.value ?? null, unit: v?.unit ?? null, mm_at_10mm_mV: v?.mm10 ?? null }; }),
    rhythm_strip: { lead: S.rr.lead, points: [...S.rr.points].sort((a, b) => a.x - b.x), result: lastRhythm },
    qt: lastQT && { inputs: { QT: lastQT.inputs.QT, QRS: lastQT.inputs.QRS, RR: lastQT.inputs.RR, lead: lastQT.inputs.lead, manual: lastQT.inputs.manual, rr_source: lastQT.inputs.auto.RR.src }, result: lastQT.result },
    voltage: { amplitudes_mV: lastAmp?.amp, n: lastAmp?.n, deepest_S: lastAmp?.sMax, reference_sex: lastLVH?.sex, female_add_mm: lastLVH?.femaleAdd, qrs_ms: lastLVH?.qrs, indices: lastLVH?.result },
  };
}
function buildReport() {
  const L = [], c = S.cal;
  L.push('INFORME CUANTITATIVO DE ECG — ECG Measurement Tool ' + VERSION);
  L.push('Prototipo experimental no validado clínicamente. Valores descriptivos, sin diagnóstico.');
  L.push('Fecha: ' + new Date().toLocaleString('es-ES'));
  if (S.file) L.push(`Archivo: ${S.file.name}${S.file.type === 'pdf' ? ` (página ${S.file.page}/${S.file.pageCount})` : ''} · SHA-256 ${S.file.sha256 ?? 'n/d'}`);
  if (S.img) L.push(`Rotación aplicada: ${fmt(S.rot, 1)}°`);
  L.push('');
  L.push('CALIBRACIÓN');
  if (c) { L.push(`  ${fmt(c.speed, 1)} mm/s · ${fmt(c.gain, 0)} mm/mV · ${fmt(c.pxPerMmX, 2)} px/mm (H) · ${fmt(c.pxPerMmY, 2)} px/mm (V)`); c.warnings.forEach(w => L.push('  ⚠ ' + w)); }
  else L.push('  Sin calibración');
  L.push(''); L.push('MEDICIONES');
  if (!S.meas.length) L.push('  (ninguna)');
  S.meas.forEach((m, i) => { const v = valueOf(m); L.push(`  ${String(i + 1).padStart(2)}. ${TYPES[m.type].label} · ${m.lead} · latido ${m.beat}: ${v ? fmt(v.value, v.unit === 'ms' ? 0 : 2) + ' ' + v.unit + (v.unit === 'mV' ? ` (${fmt(v.mm10, 1)} mm a 10 mm/mV)` : '') : 'n/d'}`); });
  if (lastQT) {
    const q = lastQT.result, I = lastQT.inputs; L.push(''); L.push('QT');
    L.push(`  Entradas: QT ${fmt(I.QT, 0)} ms · QRS ${fmt(I.QRS, 0)} ms · RR ${fmt(I.RR, 0)} ms (FC ${fmt(q.HR, 1)} lpm)${I.lead ? ' · derivación ' + I.lead : ''}`);
    L.push(`  QTc Bazett ${fmt(q.QTc_Bazett, 0)} · Fridericia ${fmt(q.QTc_Fridericia, 0)} · Framingham ${fmt(q.QTc_Framingham, 0)} · Hodges ${fmt(q.QTc_Hodges, 0)} ms`);
    if (q.JT !== undefined) L.push(`  JT ${fmt(q.JT, 0)} ms · JTc (Bazett, JT/√RR) ${fmt(q.JTc_Bazett, 0)} ms · JTc (Fridericia, JT/∛RR) ${fmt(q.JTc_Fridericia, 0)} ms`);
  }
  if (lastLVH && Object.keys(lastLVH.result).length) {
    L.push(''); L.push(`ÍNDICES DE VOLTAJE (normalizados a 10 mm/mV; umbrales de referencia: ${lastLVH.sex === 'F' ? 'mujer' : 'varón'})`);
    for (const r of Object.values(lastLVH.result)) L.push(`  ${r.name} [${r.formula}]: ${fmt(r.value, r.unit === 'mm·ms' ? 0 : 1)} ${r.unit} · umbral ${r.threshold} · ${r.met ? 'supera' : 'no supera'}`);
    L.push('  Los índices de voltaje no equivalen a hipertrofia ventricular anatómica.');
  }
  if (lastRhythm) {
    const r = lastRhythm; L.push(''); L.push(`TIRA DE RITMO (${r.lead})`);
    L.push(`  RR (ms): ${r.rr.map(x => fmt(x, 0)).join(', ')}`);
    L.push(`  RR medio ${fmt(r.RR_mean, 0)} ms · FC media ${fmt(r.HR_mean, 1)} (mín ${fmt(r.HR_min, 1)}, máx ${fmt(r.HR_max, 1)}) lpm · DE ${fmt(r.SDRR, 1)} ms · CV ${fmt(r.CV_pct, 1)} % · RMSSD ${fmt(r.RMSSD, 1)} ms`);
    L.push('  Estadística descriptiva; no es diagnóstico de arritmia ni análisis validado de VFC.');
  }
  return L.join('\n');
}
function download(name, blob) {
  const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
const baseName = () => (S.file?.name || 'ecg').replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '_') + (S.file?.type === 'pdf' ? `_p${S.file.page}` : '');
function csv() {
  const rows = [['n', 'parametro', 'tipo', 'derivacion', 'latido', 'valor', 'unidad', 'mm_10mm_mV', 'x1_px', 'y1_px', 'x2_px', 'y2_px', 'velocidad_mm_s', 'ganancia_mm_mV', 'px_mm_h', 'px_mm_v', 'rotacion_deg', 'archivo_sha256']];
  S.meas.forEach((m, i) => { const v = valueOf(m); rows.push([i + 1, TYPES[m.type].label, m.type, m.lead, m.beat, v?.value?.toFixed(3), v?.unit, v?.mm10?.toFixed(2), m.a.x.toFixed(2), m.a.y.toFixed(2), m.b.x.toFixed(2), m.b.y.toFixed(2), S.cal?.speed, S.cal?.gain, S.cal?.pxPerMmX.toFixed(4), S.cal?.pxPerMmY.toFixed(4), S.rot, S.file?.sha256]); });
  const rs = lastRhythm; if (rs) rs.rr.forEach((r, i) => rows.push([`RR${i + 1}`, 'RR tira de ritmo', 'RR_strip', S.rr.lead, i + 1, r.toFixed(3), 'ms', '', '', '', '', '', S.cal?.speed, S.cal?.gain, S.cal?.pxPerMmX.toFixed(4), S.cal?.pxPerMmY.toFixed(4), S.rot, S.file?.sha256]));
  return '﻿' + rows.map(r => r.map(csvEscape).join(';')).join('\r\n');
}
function needData() { if (!S.img) throw new Error('Abra primero un ECG'); }
$('copyReport').onclick = guard(async () => {
  const t = buildReport();
  try { await navigator.clipboard.writeText(t); toast('Informe copiado al portapapeles'); }
  catch { const ta = Object.assign(document.createElement('textarea'), { value: t }); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('Informe copiado'); }
});
$('dlTxt').onclick = guard(() => { needData(); download(baseName() + '_informe.txt', new Blob([buildReport()], { type: 'text/plain;charset=utf-8' })); });
$('dlJson').onclick = guard(() => { needData(); download(baseName() + '_sesion.json', new Blob([JSON.stringify(session(), null, 2)], { type: 'application/json' })); });
$('dlCsv').onclick = guard(() => { needData(); download(baseName() + '_mediciones.csv', new Blob([csv()], { type: 'text/csv;charset=utf-8' })); });
$('dlPng').onclick = guard(async () => {
  needData();
  const c = document.createElement('canvas'); c.width = S.img.width; c.height = S.img.height; const g = c.getContext('2d');
  g.drawImage(S.img, 0, 0);
  const k = Math.max(1, Math.min(S.img.width, S.img.height) / 900); const sel = S.sel; S.sel = null; drawOverlay(g, p => p, k); S.sel = sel;
  g.font = `${14 * k}px system-ui,sans-serif`; g.fillStyle = 'rgba(255,255,255,.9)'; g.fillRect(0, 0, 640 * k, 22 * k); g.fillStyle = '#b3261e';
  g.fillText('Prototipo experimental no validado clínicamente · ECG Measurement Tool', 6 * k, 16 * k);
  const blob = await new Promise(r => c.toBlob(r, 'image/png')); download(baseName() + '_mediciones.png', blob);
});
$('loadJson').onchange = guard(async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return; needData();
  const d = JSON.parse(await f.text());
  if (d.file?.sha256 && S.file?.sha256 && d.file.sha256 !== S.file.sha256) throw new Error('La sesión corresponde a otro archivo (SHA-256 distinto)');
  if (S.file.type === 'pdf' && d.file?.page && d.file.page !== S.file.page) { await renderPdfPage(d.file.page); $('page').value = d.file.page; }
  S.rot = 0; rebuildWorking(); clearMarks();
  const deg = d.image?.rotation_deg || 0;
  S.rot = deg; rebuildWorking();
  const cal = d.calibration || {};
  for (const [id, v] of [['hMm', cal.horizontal_mm], ['vMm', cal.vertical_mm], ['speed', cal.speed_mm_s], ['gain', cal.gain_mm_mV]]) if (v) $(id).value = v;
  S.calH = cal.horizontal_segment || null; S.calV = cal.vertical_segment || null;
  S.meas = (d.measurements || []).filter(m => TYPES[m.type]).map(m => ({ id: m.id || uid(), type: m.type, lead: m.lead, beat: m.beat, a: { ...m.a }, b: { ...m.b } }));
  S.rr = { lead: d.rhythm_strip?.lead || 'II', points: (d.rhythm_strip?.points || []).map(p => ({ x: p.x, y: p.y, id: p.id || uid() })) };
  $('rLead').value = S.rr.lead; $('fine').value = ((deg % 90) + 90 + 45) % 90 - 45;
  fitView(); updateAll(); toast('Sesión restaurada');
});

// ---------- controles ----------
fillSelect($('mType'), Object.entries(TYPES).map(([k, t]) => [k, t.label]), 'QT');
fillSelect($('mLead'), LEADS.map(l => [l, l]), 'II');
fillSelect($('rLead'), LEADS.map(l => [l, l]), 'II');
for (const l of LEADS) $('qtLead').add(new Option(l, l));
for (const b of document.querySelectorAll('#modes button')) b.onclick = () => { if (!S.img) { toast('Abra primero un ECG', true); return; } setMode(b.dataset.mode); if (b.dataset.mode.startsWith('cal')) showTab('cal'); if (b.dataset.mode === 'measure') showTab('meas'); if (b.dataset.mode === 'rhythm') showTab('rr'); };
for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => showTab(b.dataset.tab);
$('file').onchange = guard(async e => { await openFile(e.target.files[0]); });
$('renderPage').onclick = guard(async () => { await renderPdfPage(+$('page').value); afterSourceChange(); });
$('page').onchange = $('renderPage').onclick;
$('loadSample').onclick = guard(async () => {
  const r = await fetch('samples/synthetic_ecg.png'); if (!r.ok) throw new Error('Ejemplo no disponible');
  await openFile(new File([await r.blob()], 'synthetic_ecg.png', { type: 'image/png' }));
});
$('zoomIn').onclick = () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, 1.4);
$('zoomOut').onclick = () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, 1 / 1.4);
$('fit').onclick = fitView;
$('rotL').onclick = () => setRotation(S.rot - 90);
$('rotR').onclick = () => setRotation(S.rot + 90);
$('fine').oninput = () => { const base = Math.round((S.rot - (((S.rot % 90) + 90 + 45) % 90 - 45)) / 90) * 90; setRotation(base + +$('fine').value); };
for (const id of ['hMm', 'vMm', 'speed', 'gain']) $(id).addEventListener('input', updateAll);
for (const id of ['qtLead', 'rrSource', 'qtQT', 'qtQRS', 'qtRR', 'sex', 'femaleAdd']) $(id).addEventListener('input', updatePanels);
$('rLead').onchange = () => { S.rr.lead = $('rLead').value; updatePanels(); };
$('rrUndo').onclick = () => { S.rr.points.pop(); updateAll(); };
$('rrClear').onclick = () => { S.rr.points = []; updateAll(); };
$('clearMeas').onclick = () => { if (!S.meas.length) return; S.meas = []; S.sel = null; updateAll(); toast('Mediciones borradas'); };
for (const b of document.querySelectorAll('[data-nudge]')) b.onclick = () => nudge(...b.dataset.nudge.split(',').map(Number));
function nudge(dx, dy) { const p = pointOfSel(); if (!p) return; const step = Math.max(0.25, 1 / S.view.scale); p.x += dx * step; p.y += dy * step; updateAll(); }
$('selOther').onclick = () => { if (S.sel && S.sel.ref !== 'rr') { S.sel.end = S.sel.end === 'a' ? 'b' : 'a'; updateAll(); } };
$('selDelete').onclick = deleteSel;
function deleteSel() {
  if (!S.sel) return;
  if (S.sel.ref === 'meas') S.meas = S.meas.filter(m => m.id !== S.sel.id);
  else if (S.sel.ref === 'rr') S.rr.points = S.rr.points.filter(p => p.id !== S.sel.id);
  else S[S.sel.ref] = null;
  S.sel = null; updateAll();
}
document.addEventListener('keydown', e => {
  if (e.target.matches('input,select,textarea')) return;
  const k = e.key;
  if (k === 'Escape') { S.pending = null; S.sel = null; updateAll(); }
  else if ((k === 'Delete' || k === 'Backspace') && S.sel) { e.preventDefault(); deleteSel(); }
  else if (k.startsWith('Arrow') && S.sel) { e.preventDefault(); const f = e.shiftKey ? 5 : 1; nudge(f * ((k === 'ArrowRight') - (k === 'ArrowLeft')), f * ((k === 'ArrowDown') - (k === 'ArrowUp'))); }
});
new ResizeObserver(() => { const had = S.img && canvas.width; resizeCanvas(); if (!had) fitView(); }).observe(stage);
setMode('pan'); showTab('file'); updatePanels();

// Interfaz mínima de solo lectura para las pruebas automatizadas de navegador.
window.__ecgTest = { toScreen, toImage, state: () => S, session, buildReport, csv };
