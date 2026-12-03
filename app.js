// ECG Measurement Tool — interfaz. Todo el procesamiento ocurre en este navegador.
import { calibrate, measurePair, qtModule, lvhModule, rrFromPoints, rhythm, rotatePoint, rotatedSize, mean, csvEscape,
  LEADS, LAYOUTS, layoutCells, leadAt, leadFromName } from './core.mjs';

const VERSION = '1.1.0-experimental';
const MAX_PIXELS = 16_000_000; // límite seguro de lienzo en iOS/iPadOS Safari
const MAX_FILE = 40 * 1024 * 1024;
const TYPES = {
  P: { label: 'Onda P (duración)', short: 'P', kind: 't' }, PR: { label: 'Intervalo PR', short: 'PR', kind: 't' },
  QRS: { label: 'Duración QRS', short: 'QRS', kind: 't' }, QT: { label: 'Intervalo QT', short: 'QT', kind: 't' },
  RR: { label: 'Intervalo RR', short: 'RR', kind: 't' }, TI: { label: 'Intervalo libre', short: 'Int', kind: 't' },
  R: { label: 'Amplitud R', short: 'R', kind: 'a' }, S: { label: 'Amplitud S', short: 'S', kind: 'a' },
  P_A: { label: 'Amplitud P', short: 'P amp', kind: 'a' }, T_A: { label: 'Amplitud T', short: 'T amp', kind: 'a' },
  ST: { label: 'Desnivel ST', short: 'ST', kind: 'a' }, A: { label: 'Amplitud libre', short: 'Amp', kind: 'a' },
};
// Protocolo guiado: orden recomendado de recogida.
const PROTOCOL = [
  { group: 'Ritmo y frecuencia', items: [
    { id: 'rhythm', kind: 'rhythm', lead: 'II', label: 'Tira de ritmo: ≥ 3 QRS consecutivos', hint: 'Marque el pico R de complejos sucesivos (mejor 6–10).' },
    { id: 'RR-II', type: 'RR', lead: 'II', hint: 'De un pico R al siguiente.' }] },
  { group: 'Intervalos', items: [
    { id: 'P-II', type: 'P', lead: 'II', hint: 'Del inicio al final de la onda P.' },
    { id: 'PR-II', type: 'PR', lead: 'II', hint: 'Del inicio de la P al inicio del QRS.' },
    { id: 'QRS-II', type: 'QRS', lead: 'II', hint: 'Del inicio al final del QRS.' },
    { id: 'QRS-V1', type: 'QRS', lead: 'V1', hint: 'Del inicio al final del QRS.' },
    { id: 'QT-II', type: 'QT', lead: 'II', hint: 'Del inicio del QRS al final de la T (método de la tangente si es dudoso).' },
    { id: 'QT-V5', type: 'QT', lead: 'V5', hint: 'Del inicio del QRS al final de la T.' }] },
  { group: 'Voltajes (línea isoeléctrica → pico)', items: [
    { id: 'S-V1', type: 'S', lead: 'V1' }, { id: 'R-V5', type: 'R', lead: 'V5' }, { id: 'R-V6', type: 'R', lead: 'V6' },
    { id: 'R-aVL', type: 'R', lead: 'aVL' }, { id: 'S-V3', type: 'S', lead: 'V3' }, { id: 'S-V4', type: 'S', lead: 'V4' },
    { id: 'R-I', type: 'R', lead: 'I' }, { id: 'S-I', type: 'S', lead: 'I' }, { id: 'R-III', type: 'R', lead: 'III' }, { id: 'S-III', type: 'S', lead: 'III' }] },
];
const ITEMS = PROTOCOL.flatMap(g => g.items.map(it => ({ ...it, group: g.group, label: it.label || `${TYPES[it.type].label} en ${it.lead}` })));
const COLORS = { cal: '#7b2cbf', t: '#0062a3', a: '#c2410c', rr: '#b5179e', sel: '#f59f00', lay: '#1d7a46' };

const $ = id => document.getElementById(id);
const canvas = $('view'), ctx = canvas.getContext('2d'), stage = $('stage');
const fmt = (x, d = 0) => Number.isFinite(x) ? x.toLocaleString('es-ES', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const uid = () => Math.random().toString(36).slice(2, 9);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const S = {
  workflow: null, // 'sheet' | 'leads'
  images: [], cur: -1,
  meas: [], rr: { imageId: null, points: [] },
  mode: 'pan', item: null, pending: null, sel: null,
  drag: null, pointers: new Map(), pinch: null, rect: null, loupe: null,
};
const cur = () => S.images[S.cur] || null;
const imgById = id => S.images.find(i => i.id === id);

// ---------- utilidades de interfaz ----------
let toastTimer;
function toast(msg, err = false) {
  const t = $('toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, err ? 5000 : 2800);
}
const hint = s => $('hint').textContent = s;
const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { console.warn(e); toast(e.message || String(e), true); } };
function fillSelect(sel, items, value) { sel.replaceChildren(...items.map(([v, l]) => new Option(l, v))); if (value !== undefined) sel.value = value; }
const imgLabel = im => im ? (im.lead ? `${im.lead} · ` : '') + im.name + (im.type === 'pdf' ? ` (p. ${im.page})` : '') : '';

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
function newImage(file, hash, isPdf) {
  const prev = S.images[S.images.length - 1];
  return { id: uid(), name: file.name, size: file.size, type: isPdf ? 'pdf' : 'image', sha256: hash, page: 1, pageCount: 1, pdf: null,
    src: null, img: null, rot: 0, lead: null, layout: null, calH: null, calV: null, view: null,
    params: prev ? { ...prev.params } : { hMm: 10, vMm: 10, speed: 25, gain: 10 } };
}
async function readImage(file) {
  if (file.size > MAX_FILE) throw new Error(`${file.name}: mayor de 40 MB`);
  const buf = await file.arrayBuffer();
  const h = new Uint8Array(buf.slice(0, 4)), isPdf = h[0] === 0x25 && h[1] === 0x50 && h[2] === 0x44 && h[3] === 0x46;
  const im = newImage(file, await sha256(buf), isPdf);
  if (isPdf) {
    const pdfjs = await loadPdfJs();
    im.pdf = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, enableXfa: false }).promise;
    im.pageCount = im.pdf.numPages; await renderPdfPage(im, 1);
  } else {
    let bmp;
    try { bmp = await createImageBitmap(new Blob([buf], { type: file.type || 'image/png' }), { imageOrientation: 'from-image' }); }
    catch { throw new Error(`${file.name}: no se pudo leer (use PNG, JPEG o PDF)`); }
    const k = Math.min(1, Math.sqrt(MAX_PIXELS / (bmp.width * bmp.height)));
    im.src = canvasFrom(bmp, Math.round(bmp.width * k), Math.round(bmp.height * k)); bmp.close?.();
    if (k < 1) toast(`${file.name}: reducida para respetar el límite de memoria del navegador`);
  }
  rebuildWorking(im);
  return im;
}
async function renderPdfPage(im, n) {
  n = Math.max(1, Math.min(im.pdf.numPages, Math.round(n) || 1));
  const page = await im.pdf.getPage(n), v1 = page.getViewport({ scale: 1 });
  const scale = Math.min(300 / 72, Math.sqrt(MAX_PIXELS / (v1.width * v1.height)), 6000 / Math.max(v1.width, v1.height));
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: g, viewport: vp }).promise; page.cleanup();
  if (im.page !== n && im.src) clearImageMarks(im);
  im.page = n; im.src = c;
}
async function addFiles(files) {
  if (!S.workflow) throw new Error('Elija primero el tipo de ECG');
  files = [...files]; if (!files.length) return;
  if (S.workflow === 'sheet') {
    if (files.length > 1) toast('Folio único: se usa solo el primer archivo');
    resetStudy(true);
  }
  const added = [];
  for (const f of (S.workflow === 'sheet' ? files.slice(0, 1) : files)) {
    const im = await readImage(f);
    if (S.workflow === 'leads') {
      const used = new Set(S.images.map(i => i.lead));
      const det = leadFromName(f.name);
      im.lead = det && !used.has(det) ? det : (LEADS.find(l => !used.has(l)) || null);
    }
    S.images.push(im); added.push(im);
  }
  selectImage(S.images.indexOf(added[0]));
  $('empty').hidden = true;
  if (S.workflow === 'sheet') hint('Folio abierto. Enderece si hace falta, calibre (↔ y ↕) y defina la plantilla de derivaciones (▦).');
  else hint(`${added.length} imagen(es) añadidas. Compruebe la derivación de cada una y calibre cada imagen.`);
  updateAll();
}
function resetStudy(keepWorkflow = true) {
  for (const im of S.images) im.pdf?.destroy?.();
  S.images = []; S.cur = -1; S.meas = []; S.rr = { imageId: null, points: [] }; S.pending = null; S.sel = null; S.item = null;
  if (!keepWorkflow) S.workflow = null;
  $('fine').value = 0; $('fineOut').textContent = '0,0°';
}
function clearImageMarks(im) {
  im.calH = im.calV = null; im.layout = null;
  S.meas = S.meas.filter(m => m.imageId !== im.id);
  if (S.rr.imageId === im.id) S.rr = { imageId: null, points: [] };
}

// ---------- imagen actual y rotación ----------
function rebuildWorking(im) {
  const w = im.src.width, h = im.src.height, { W, H } = rotatedSize(w, h, im.rot);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.translate(W / 2, H / 2); g.rotate(im.rot * Math.PI / 180); g.drawImage(im.src, -w / 2, -h / 2);
  im.img = c;
}
function selectImage(i) {
  const old = cur(); if (old) old.view = { ...view };
  S.cur = Math.max(0, Math.min(S.images.length - 1, i)); S.pending = null;
  const im = cur(); if (!im) return;
  if (im.view) Object.assign(view, im.view); else fitView();
  const fine = ((im.rot % 90) + 90 + 45) % 90 - 45; $('fine').value = fine; $('fineOut').textContent = fmt(fine, 1) + '°';
  for (const k of ['hMm', 'vMm', 'speed', 'gain']) $(k).value = im.params[k];
  $('layoutKind').value = im.layout?.kind || '3x4r';
  $('pdfRow').hidden = !(im.type === 'pdf' && im.pageCount > 1);
  if (im.type === 'pdf') { $('page').max = im.pageCount; $('page').value = im.page; $('pageCount').textContent = `de ${im.pageCount}`; }
}
function imagePoints(im) {
  const out = [];
  for (const seg of [im.calH, im.calV, im.layout]) if (seg) out.push(seg.a, seg.b);
  for (const m of S.meas) if (m.imageId === im.id) out.push(m.a, m.b);
  if (S.rr.imageId === im.id) out.push(...S.rr.points);
  if (S.pending && im === cur()) out.push(S.pending.p);
  return out;
}
function setRotation(deg) {
  const im = cur(); if (!im) return;
  const w = im.src.width, h = im.src.height, old = im.rot, o = rotatedSize(w, h, old);
  deg = Math.round(deg * 10) / 10;
  const n = rotatedSize(w, h, deg);
  const map = p => rotatePoint(rotatePoint(p, -old, o.W, o.H, w, h), deg, w, h, n.W, n.H);
  for (const p of imagePoints(im)) { const r = map(p); p.x = r.x; p.y = r.y; }
  const c0 = map({ x: (stage.clientWidth / 2 - view.ox) / view.scale, y: (stage.clientHeight / 2 - view.oy) / view.scale });
  im.rot = deg; rebuildWorking(im);
  view.ox = stage.clientWidth / 2 - c0.x * view.scale; view.oy = stage.clientHeight / 2 - c0.y * view.scale;
  const fine = ((deg % 90) + 90 + 45) % 90 - 45; $('fine').value = fine; $('fineOut').textContent = fmt(fine, 1) + '°';
  updateAll();
}

// ---------- vista ----------
const view = { scale: 1, ox: 0, oy: 0 };
const toScreen = p => ({ x: p.x * view.scale + view.ox, y: p.y * view.scale + view.oy });
const toImage = p => ({ x: (p.x - view.ox) / view.scale, y: (p.y - view.oy) / view.scale });
function fitRect(x0, y0, x1, y1, pad = 0.98) {
  const W = stage.clientWidth, H = stage.clientHeight, k = Math.min(40, Math.min(W / (x1 - x0), H / (y1 - y0)) * pad);
  Object.assign(view, { scale: k, ox: (W - (x1 - x0) * k) / 2 - x0 * k, oy: (H - (y1 - y0) * k) / 2 - y0 * k }); draw();
}
function fitView() { const im = cur(); if (im) fitRect(0, 0, im.img.width, im.img.height); }
function zoomAt(sx, sy, factor) {
  const ns = Math.min(40, Math.max(0.03, view.scale * factor)), f = ns / view.scale;
  view.ox = sx - (sx - view.ox) * f; view.oy = sy - (sy - view.oy) * f; view.scale = ns; draw();
}
function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(stage.clientWidth * dpr); canvas.height = Math.round(stage.clientHeight * dpr); draw();
}
/** Encuadra la derivación pedida (celda de la plantilla en folio; imagen correspondiente en modo por derivación). */
function goToLead(lead, rhythmRow = false) {
  if (S.workflow === 'leads') {
    const i = S.images.findIndex(im => im.lead === lead);
    if (i < 0) { toast(`No hay imagen asignada a ${lead}. Añádala o asígnela en Archivo.`, true); return false; }
    if (i !== S.cur) { selectImage(i); updateAll(); }
    return true;
  }
  const im = cur(); if (!im?.layout) return true;
  const cells = layoutCells(im.layout).filter(c => c.lead === lead);
  const c = cells.find(c => c.rhythm === rhythmRow) || cells[0];
  if (c) fitRect(c.x0, c.y0, c.x1, c.y1, 0.96);
  return true;
}

// ---------- dibujo ----------
function draw() {
  const dpr = window.devicePixelRatio || 1, im = cur();
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
  $('zoomLabel').textContent = Math.round(view.scale * 100) + ' %';
  if (!im) return;
  ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.ox, dpr * view.oy);
  ctx.imageSmoothingEnabled = view.scale < 3; ctx.drawImage(im.img, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOverlay(ctx, im, toScreen, 1);
  if (S.rect) { ctx.strokeStyle = S.mode === 'layout' ? COLORS.lay : COLORS.sel; ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5; const r = S.rect; ctx.strokeRect(Math.min(r.x0, r.x1), Math.min(r.y0, r.y1), Math.abs(r.x1 - r.x0), Math.abs(r.y1 - r.y0)); ctx.setLineDash([]); }
  if (S.loupe) drawLoupe(im);
}
function label(g, text, x, y, color, k) {
  g.font = `${12 * k}px system-ui,sans-serif`; const w = g.measureText(text).width;
  g.fillStyle = 'rgba(255,255,255,.88)'; g.fillRect(x - 2 * k, y - 12 * k, w + 4 * k, 15 * k);
  g.fillStyle = color; g.fillText(text, x, y);
}
function handle(g, s, color, selected, k) {
  g.beginPath(); g.arc(s.x, s.y, (selected ? 7 : 5) * k, 0, 7); g.fillStyle = selected ? COLORS.sel : '#fff'; g.fill();
  g.lineWidth = 2 * k; g.strokeStyle = color; g.stroke();
  g.beginPath(); g.moveTo(s.x - 2 * k, s.y); g.lineTo(s.x + 2 * k, s.y); g.moveTo(s.x, s.y - 2 * k); g.lineTo(s.x, s.y + 2 * k); g.lineWidth = k; g.stroke();
}
/** Dibuja plantilla y cursores de la imagen im. T: coordenadas de imagen → espacio de dibujo; k: escala de grosores. */
function drawOverlay(g, im, T, k) {
  const isSel = (ref, id, end) => S.sel && S.sel.ref === ref && S.sel.id === id && (end === undefined || S.sel.end === end);
  g.lineCap = 'round';
  if (im.layout) {
    g.strokeStyle = COLORS.lay; g.lineWidth = 1.2 * k; g.setLineDash([5 * k, 5 * k]);
    for (const c of layoutCells(im.layout)) {
      const a = T({ x: c.x0, y: c.y0 }), b = T({ x: c.x1, y: c.y1 }); g.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      label(g, c.rhythm ? `${c.lead} (ritmo)` : c.lead, a.x + 4 * k, b.y - 5 * k, COLORS.lay, k);
    }
    g.setLineDash([]);
    handle(g, T(im.layout.a), COLORS.lay, isSel('layout', im.id, 'a'), k); handle(g, T(im.layout.b), COLORS.lay, isSel('layout', im.id, 'b'), k);
  }
  for (const key of ['calH', 'calV']) {
    const seg = im[key]; if (!seg) continue;
    const a = T(seg.a), b = T(seg.b); g.strokeStyle = COLORS.cal; g.lineWidth = 2 * k; g.setLineDash([6 * k, 4 * k]);
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); g.setLineDash([]);
    label(g, `${key === 'calH' ? 'H' : 'V'} ${fmt(key === 'calH' ? im.params.hMm : im.params.vMm, 1)} mm`, (a.x + b.x) / 2 + 6 * k, (a.y + b.y) / 2 - 6 * k, COLORS.cal, k);
    handle(g, a, COLORS.cal, isSel(key, im.id, 'a'), k); handle(g, b, COLORS.cal, isSel(key, im.id, 'b'), k);
  }
  let i = 0;
  S.meas.forEach((m, n) => {
    if (m.imageId !== im.id) return;
    const t = TYPES[m.type].kind, col = isSel('meas', m.id) ? COLORS.sel : COLORS[t];
    const a = T(m.a), b = T(m.b); g.strokeStyle = col; g.lineWidth = 2 * k; g.beginPath();
    if (t === 't') {
      g.moveTo(a.x, a.y - 14 * k); g.lineTo(a.x, a.y + 14 * k); g.moveTo(b.x, b.y - 14 * k); g.lineTo(b.x, b.y + 14 * k);
      g.moveTo(a.x, a.y); g.lineTo(b.x, a.y); g.stroke();
      g.setLineDash([3 * k, 3 * k]); g.beginPath(); g.moveTo(b.x, a.y); g.lineTo(b.x, b.y); g.stroke(); g.setLineDash([]);
    } else {
      g.moveTo(a.x - 14 * k, a.y); g.lineTo(a.x + 14 * k, a.y); g.moveTo(b.x - 14 * k, b.y); g.lineTo(b.x + 14 * k, b.y);
      g.moveTo(a.x, a.y); g.lineTo(a.x, b.y); g.stroke();
    }
    const v = valueOf(m);
    const lx = t === 't' ? Math.min(a.x, b.x) : Math.max(a.x, b.x) + 6 * k, ly = Math.min(a.y, b.y) - (18 + 15 * (i++ % 4)) * k;
    label(g, `${n + 1}·${TYPES[m.type].short} ${m.lead} ${v ? fmt(v.value, v.unit === 'ms' ? 0 : 2) + ' ' + v.unit : ''}`, lx, ly, col, k);
    handle(g, a, col, isSel('meas', m.id, 'a'), k); handle(g, b, col, isSel('meas', m.id, 'b'), k);
  });
  if (S.rr.imageId === im.id && S.rr.points.length) {
    const rp = [...S.rr.points].sort((p, q) => p.x - q.x), cal = calOf(im); g.strokeStyle = COLORS.rr; g.lineWidth = 1.5 * k;
    rp.forEach((p, j) => { if (!j) return; const s0 = T(rp[j - 1]), s = T(p); g.beginPath(); g.moveTo(s0.x, s0.y); g.lineTo(s.x, s.y); g.stroke();
      if (cal) label(g, fmt((p.x - rp[j - 1].x) * cal.msPerPx, 0), (s0.x + s.x) / 2 - 10 * k, Math.min(s0.y, s.y) - 10 * k, COLORS.rr, k); });
    rp.forEach(p => handle(g, T(p), COLORS.rr, isSel('rr', p.id), k));
  }
  if (S.pending && im === cur()) handle(g, T(S.pending.p), COLORS.sel, true, k);
}
function drawLoupe(im) {
  const R = 70, Z = 4, { sx, sy } = S.loupe;
  const cx = sx < stage.clientWidth / 2 ? stage.clientWidth - R - 12 : R + 12, cy = R + 12;
  const p = toImage({ x: sx, y: sy }), scale = view.scale * Z, dpr = window.devicePixelRatio || 1;
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); ctx.clip();
  ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * (cx - p.x * scale), dpr * (cy - p.y * scale));
  ctx.imageSmoothingEnabled = false; ctx.drawImage(im.img, 0, 0); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawOverlay(ctx, im, q => ({ x: cx + (q.x - p.x) * scale, y: cy + (q.y - p.y) * scale }), 1);
  ctx.restore();
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.lineWidth = 2; ctx.strokeStyle = '#0f3442'; ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx - 10, cy); ctx.lineTo(cx + 10, cy); ctx.moveTo(cx, cy - 10); ctx.lineTo(cx, cy + 10); ctx.strokeStyle = COLORS.sel; ctx.lineWidth = 1; ctx.stroke();
}

// ---------- calibración y valores ----------
function calOf(im) {
  if (!im?.calH || !im.calV) return null;
  try { return calibrate(im.calH, im.calV, im.params.hMm, im.params.vMm, im.params.speed, im.params.gain); } catch { return null; }
}
function calError(im) {
  if (!im?.calH || !im.calV) return null;
  try { calibrate(im.calH, im.calV, im.params.hMm, im.params.vMm, im.params.speed, im.params.gain); return null; } catch (e) { return e.message; }
}
function valueOf(m) {
  const cal = calOf(imgById(m.imageId)); if (!cal) return null;
  const r = measurePair(m.a, m.b, cal);
  return TYPES[m.type].kind === 't' ? { value: r.ms, unit: 'ms' } : { value: r.mV, unit: 'mV', mm10: r.mV * 10 };
}

// ---------- interacción con el puntero ----------
function screenPos(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function hitTest(im, s, coarse) {
  const R = coarse ? 24 : 12; let best = null, bd = R;
  const test = (p, ref, id, end) => { const q = toScreen(p), d = Math.hypot(q.x - s.x, q.y - s.y); if (d < bd) { bd = d; best = { ref, id, end, p }; } };
  for (const key of ['calH', 'calV', 'layout']) if (im[key]) { test(im[key].a, key, im.id, 'a'); test(im[key].b, key, im.id, 'b'); }
  for (const m of S.meas) if (m.imageId === im.id) { test(m.a, 'meas', m.id, 'a'); test(m.b, 'meas', m.id, 'b'); }
  if (S.rr.imageId === im.id) for (const p of S.rr.points) test(p, 'rr', p.id, 'p');
  return best;
}
function pointOfSel(sel = S.sel) {
  if (!sel) return null;
  if (['calH', 'calV', 'layout'].includes(sel.ref)) return imgById(sel.id)?.[sel.ref]?.[sel.end];
  if (sel.ref === 'meas') return S.meas.find(m => m.id === sel.id)?.[sel.end];
  if (sel.ref === 'rr') return S.rr.points.find(p => p.id === sel.id);
}
canvas.addEventListener('pointerdown', e => {
  const im = cur(); if (!im) return;
  canvas.setPointerCapture(e.pointerId);
  const s = screenPos(e); S.pointers.set(e.pointerId, s);
  if (S.pointers.size === 2) {
    const [p1, p2] = [...S.pointers.values()];
    S.pinch = { d: Math.hypot(p2.x - p1.x, p2.y - p1.y), cx: (p1.x + p2.x) / 2, cy: (p1.y + p2.y) / 2 };
    S.drag = null; S.rect = null; S.loupe = null; return;
  }
  const coarse = e.pointerType === 'touch' || e.pointerType === 'pen';
  const hit = !['zoomrect', 'layout'].includes(S.mode) ? hitTest(im, s, coarse) : null;
  if (hit) {
    S.sel = { ref: hit.ref, id: hit.id, end: hit.end };
    const ip = toImage(s); S.drag = { kind: 'handle', dx: hit.p.x - ip.x, dy: hit.p.y - ip.y, sx: s.x, sy: s.y, moved: false, touch: coarse };
    updateAll(); return;
  }
  if (S.mode === 'zoomrect' || S.mode === 'layout') { S.rect = { x0: s.x, y0: s.y, x1: s.x, y1: s.y }; S.drag = { kind: 'rect' }; return; }
  S.drag = { kind: 'pan', sx: s.x, sy: s.y, ox: view.ox, oy: view.oy, moved: false };
});
canvas.addEventListener('pointermove', e => {
  if (!S.pointers.has(e.pointerId)) return;
  const s = screenPos(e); S.pointers.set(e.pointerId, s);
  if (S.pinch && S.pointers.size >= 2) {
    const [p1, p2] = [...S.pointers.values()], d = Math.hypot(p2.x - p1.x, p2.y - p1.y), cx = (p1.x + p2.x) / 2, cy = (p1.y + p2.y) / 2;
    view.ox += cx - S.pinch.cx; view.oy += cy - S.pinch.cy; zoomAt(cx, cy, d / S.pinch.d); S.pinch = { d, cx, cy }; return;
  }
  const D = S.drag; if (!D) return;
  if (D.kind === 'handle') {
    const p = pointOfSel(); if (!p) return;
    if (!D.moved && Math.hypot(s.x - D.sx, s.y - D.sy) < (D.touch ? 6 : 3)) return; // un toque no mueve el punto
    const ip = toImage(s); p.x = ip.x + D.dx; p.y = ip.y + D.dy; D.moved = true;
    S.loupe = D.touch ? { sx: toScreen(p).x, sy: toScreen(p).y } : null;
    draw(); scheduleUpdate(); return;
  }
  if (D.kind === 'rect') { S.rect.x1 = s.x; S.rect.y1 = s.y; draw(); return; }
  if (D.kind === 'pan') {
    if (Math.hypot(s.x - D.sx, s.y - D.sy) > 6) D.moved = true;
    if (D.moved) { view.ox = D.ox + s.x - D.sx; view.oy = D.oy + s.y - D.sy; draw(); }
  }
});
function endPointer(e) {
  if (!S.pointers.has(e.pointerId)) return;
  const s = screenPos(e); S.pointers.delete(e.pointerId);
  if (S.pinch) { if (S.pointers.size < 2) S.pinch = null; S.drag = null; return; }
  const D = S.drag; S.drag = null; S.loupe = null; if (!D) return;
  if (D.kind === 'handle') {
    // Un toque sin desplazamiento sobre un punto existente en un modo de marcado coloca un punto nuevo
    // (p. ej. el inicio del QRS compartido por QRS y QT); en modo Mover solo lo selecciona.
    if (!D.moved && e.type === 'pointerup' && S.mode !== 'pan') tap(toImage(s)); else updateAll();
    return;
  }
  if (D.kind === 'rect') {
    const r = S.rect; S.rect = null;
    const p = toImage({ x: Math.min(r.x0, r.x1), y: Math.min(r.y0, r.y1) }), q = toImage({ x: Math.max(r.x0, r.x1), y: Math.max(r.y0, r.y1) });
    if (Math.abs(r.x1 - r.x0) > 10 && Math.abs(r.y1 - r.y0) > 10) {
      if (S.mode === 'layout') setLayout(p, q); else fitRect(p.x, p.y, q.x, q.y, 1);
    }
    draw(); return;
  }
  if (D.kind === 'pan' && !D.moved && e.type === 'pointerup') tap(toImage(s));
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('wheel', e => { if (!cur()) return; e.preventDefault(); const s = screenPos(e); zoomAt(s.x, s.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))); }, { passive: false });

function setLayout(a, b) {
  const im = cur(); im.layout = { kind: $('layoutKind').value, a, b }; S.sel = null;
  setMode('measure'); showTab('proto'); updateAll();
  hint('Plantilla definida: cada medición toma la derivación de la celda donde se marca. Ajuste las esquinas verdes si no coinciden.');
}
function leadForPoint(im, p) {
  if (S.workflow === 'leads') return im.lead;
  return im.layout ? leadAt(im.layout, p) : null;
}
function tap(p) {
  const im = cur();
  if (p.x < 0 || p.y < 0 || p.x > im.img.width || p.y > im.img.height) { toast('Fuera de la imagen', true); return; }
  const m = S.mode;
  if (m === 'pan') { if (S.sel) { S.sel = null; updateAll(); } return; }
  if (m === 'rhythm') {
    if (S.rr.imageId && S.rr.imageId !== im.id && S.rr.points.length) { toast('La tira de ritmo está en otra imagen. Bórrela en la pestaña Ritmo para empezar aquí.', true); return; }
    if (!calOf(im)) { toast('Calibre primero esta imagen', true); return; }
    if (!S.rr.points.length) S.rr.lead = leadForPoint(im, p) || $('rLead').value;
    const pt = { x: p.x, y: p.y, id: uid() }; S.rr.imageId = im.id; S.rr.points.push(pt); S.sel = { ref: 'rr', id: pt.id, end: 'p' };
    $('rLead').value = S.rr.lead; updateAll(); hint(`Ritmo (${S.rr.lead}): ${S.rr.points.length} complejos marcados.`); return;
  }
  if (!S.pending) { S.pending = { p: { ...p } }; draw(); hint('Marque el segundo punto.'); return; }
  const a = S.pending.p, b = { ...p }; S.pending = null;
  if (m === 'calH' || m === 'calV') {
    im[m] = { a, b }; S.sel = { ref: m, id: im.id, end: 'b' }; showTab('cal');
    if (m === 'calH' && !im.calV) { setMode('calV'); hint('Ahora marque dos puntos verticales de la cuadrícula.'); }
    else if (calOf(im)) {
      if (S.workflow === 'sheet' && !im.layout) { setMode('layout'); hint('Calibración lista. Arrastre un rectángulo que abarque el bloque de derivaciones (y la tira de ritmo si la hay).'); }
      else if (S.item) activate(S.item);
      else { setMode('measure'); showTab('proto'); hint('Calibración lista. Siga el protocolo o mida libremente.'); }
    }
  } else if (m === 'measure') {
    if (!calOf(im)) { toast('Calibre primero esta imagen (↔ y ↕)', true); updateAll(); return; }
    const type = S.item?.type || $('mType').value;
    const auto = leadForPoint(im, a);
    if (S.workflow === 'leads' && !auto) { toast('Asigne la derivación de esta imagen en Archivo', true); updateAll(); return; }
    const lead = auto || S.item?.lead || $('mLead').value;
    const beat = Math.max(1, +$('mBeat').value || 1);
    const mm = { id: uid(), imageId: im.id, type, lead, beat, a, b, item: S.item?.id || null };
    S.meas.push(mm); S.sel = { ref: 'meas', id: mm.id, end: 'b' };
    const v = valueOf(mm);
    hint(`${TYPES[type].label} ${lead}: ${fmt(v.value, v.unit === 'ms' ? 0 : 2)} ${v.unit}. Arrastre los puntos para corregir.`);
    if (S.item && S.item.lead !== lead) toast(`Medición asignada a ${lead} por su posición (el protocolo pedía ${S.item.lead})`, true);
    if (S.item && S.item.type === type && S.item.lead === lead) advance();
  }
  updateAll();
}

function setMode(m) {
  S.mode = m; S.pending = null; stage.dataset.mode = m;
  for (const b of document.querySelectorAll('#modes button')) b.setAttribute('aria-pressed', b.dataset.mode === m);
  const msg = { pan: 'Arrastre para desplazar; pellizque o use la rueda para ampliar. Toque un punto para seleccionarlo.',
    zoomrect: 'Arrastre un rectángulo sobre la región que quiere ampliar.',
    calH: 'Calibración horizontal: marque dos puntos de la cuadrícula separados por la distancia indicada.',
    calV: 'Calibración vertical: marque dos puntos de la cuadrícula separados por la distancia indicada.',
    layout: 'Plantilla: arrastre un rectángulo desde la esquina superior izquierda del bloque de derivaciones hasta la inferior derecha.',
    measure: S.item ? `${S.item.label}: marque dos puntos. ${S.item.hint || ''}` : 'Medición: marque dos puntos.',
    rhythm: S.item ? `${S.item.label}. ${S.item.hint || ''}` : 'Ritmo: marque complejos QRS sucesivos.' }[m];
  hint(msg); draw();
}

// ---------- protocolo guiado ----------
function itemDone(it) {
  if (it.kind === 'rhythm') return S.rr.points.length >= 3 ? S.rr.points.length - 1 : 0;
  return S.meas.filter(m => m.type === it.type && m.lead === it.lead).length;
}
function activate(it) {
  if (!cur()) { toast('Abra primero el ECG', true); return; }
  S.item = it; if (it.type) $('mType').value = it.type; if (it.lead) $('mLead').value = it.lead;
  if (!goToLead(it.lead, it.kind === 'rhythm')) { renderProtocol(); return; }
  const im = cur();
  if (!calOf(im)) { setMode(im.calH ? 'calV' : 'calH'); showTab('cal'); toast(`Calibre primero ${S.workflow === 'leads' ? 'la imagen de ' + it.lead : 'el folio'}`); renderProtocol(); return; }
  setMode(it.kind === 'rhythm' ? 'rhythm' : 'measure'); showTab('proto');
  renderProtocol();
}
function advance() {
  const i = ITEMS.findIndex(x => x.id === S.item?.id);
  const next = ITEMS.slice(i + 1).find(x => !itemDone(x)) || ITEMS.find(x => !itemDone(x));
  if (next) activate(next); else { S.item = null; setMode('pan'); toast('Protocolo completo. Revise el resumen.'); showTab('sum'); }
}
function renderProtocol() {
  const box = $('protoList'), done = ITEMS.filter(itemDone).length;
  $('protoProgress').textContent = `${done} de ${ITEMS.length} completados`;
  $('protoBar').style.width = `${100 * done / ITEMS.length}%`;
  box.replaceChildren(...PROTOCOL.map(g => {
    const sec = document.createElement('div'); sec.className = 'pgroup';
    sec.append(Object.assign(document.createElement('h3'), { textContent: g.group }));
    for (const raw of g.items) {
      const it = ITEMS.find(x => x.id === raw.id), n = itemDone(it);
      const b = document.createElement('button'); b.className = 'pitem' + (n ? ' done' : '') + (S.item?.id === it.id ? ' active' : '');
      b.dataset.item = it.id;
      let val = '';
      if (it.kind === 'rhythm') { const rs = rhythmStats(); val = rs ? `${fmt(rs.HR_mean, 0)} lpm · ${rs.n} RR` : (S.rr.points.length ? `${S.rr.points.length} QRS` : ''); }
      else { const r = meanOf(it.type, it.lead); if (r.n) val = `${fmt(r.value, TYPES[it.type].kind === 't' ? 0 : 2)} ${TYPES[it.type].kind === 't' ? 'ms' : 'mV'}${r.n > 1 ? ` (n=${r.n})` : ''}`; }
      const avail = S.workflow !== 'leads' || S.images.some(im => im.lead === it.lead);
      b.innerHTML = `<span class="pmark">${n ? '✓' : '○'}</span><span class="plabel">${esc(it.label)}</span><span class="pval">${esc(val || (avail ? '' : 'sin imagen'))}</span>`;
      b.onclick = () => activate(it);
      sec.append(b);
    }
    return sec;
  }));
}

// ---------- paneles ----------
function showTab(t) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b.dataset.tab === t);
  for (const el of document.querySelectorAll('.tab')) el.hidden = el.id !== 'tab-' + t;
}
let upd = 0;
function scheduleUpdate() { if (!upd) upd = requestAnimationFrame(() => { upd = 0; updatePanels(); }); }
function updateAll() { draw(); updatePanels(); }

function updatePanels() {
  const im = cur();
  for (const [id, w] of [['wfSheet', 'sheet'], ['wfLeads', 'leads'], ['wfSheet2', 'sheet'], ['wfLeads2', 'leads']]) $(id).setAttribute('aria-pressed', S.workflow === w);
  $('wfChooser').hidden = !!S.workflow; $('emptyFile').hidden = !S.workflow;
  $('fileBox').hidden = !S.workflow;
  $('file').multiple = S.workflow === 'leads';
  $('fileLabelText').textContent = S.workflow === 'leads' ? 'Añadir fotografías o PDF (una por derivación; puede seleccionar varias)' : 'Fotografía o PDF del folio completo';
  $('layoutBox').hidden = S.workflow !== 'sheet';
  document.querySelector('[data-mode=layout]').hidden = S.workflow !== 'sheet';
  $('wfHelp').innerHTML = !S.workflow ? 'Elija cómo llega el ECG.' : S.workflow === 'sheet'
    ? '<b>Folio único:</b> 1) abrir · 2) enderezar · 3) calibrar ↔ ↕ · 4) definir la plantilla ▦ · 5) seguir el protocolo. La derivación se asigna sola según la celda.'
    : '<b>Imagen por derivación:</b> 1) añadir las fotos · 2) revisar la derivación de cada una · 3) calibrar <u>cada imagen</u> (cada foto tiene su escala) · 4) seguir el protocolo: la app abre la imagen de la derivación pedida.';
  $('applyParamsAll').hidden = S.workflow !== 'leads';
  renderImageList();
  // calibración
  const cal = calOf(im), cs = $('calStatus'), cw = $('calWarn');
  $('calImg').textContent = im ? `Imagen: ${imgLabel(im)}` : '';
  if (cal) {
    cs.className = 'box ok';
    cs.innerHTML = `Calibrado: <b>${fmt(cal.pxPerMmX, 2)}</b> px/mm (H) · <b>${fmt(cal.pxPerMmY, 2)}</b> px/mm (V)<br>${fmt(cal.speed, 1)} mm/s · ${fmt(cal.gain, 0)} mm/mV → 1 px = ${fmt(cal.msPerPx, 2)} ms · ${fmt(cal.mvPerPx * 1000, 1)} µV`;
    cw.replaceChildren(...cal.warnings.map(w => Object.assign(document.createElement('div'), { className: 'alert', textContent: '⚠ ' + w })));
  } else {
    cs.className = 'box'; cs.textContent = calError(im) || (im ? `Sin calibración. Horizontal: ${im.calH ? '✓' : 'pendiente'} · Vertical: ${im.calV ? '✓' : 'pendiente'}` : 'Sin imagen.');
    cw.replaceChildren();
  }
  $('layoutStatus').textContent = im?.layout ? `Plantilla ${LAYOUTS[im.layout.kind].label} definida.` : 'Sin plantilla: la derivación se toma del selector de Mediciones.';
  // selección
  const sb = $('selBox'), p = pointOfSel(); sb.hidden = !p;
  if (p) {
    let t = '';
    if (S.sel.ref === 'meas') { const m = S.meas.find(x => x.id === S.sel.id), v = valueOf(m); t = `#${S.meas.indexOf(m) + 1} ${TYPES[m.type].label} ${m.lead}, latido ${m.beat}${v ? ` = ${fmt(v.value, v.unit === 'ms' ? 0 : 2)} ${v.unit}` : ''} (extremo ${S.sel.end === 'a' ? '1' : '2'})`; }
    else if (S.sel.ref === 'rr') t = 'Punto de la tira de ritmo';
    else if (S.sel.ref === 'layout') t = `Esquina ${S.sel.end === 'a' ? '1' : '2'} de la plantilla`;
    else t = `Calibración ${S.sel.ref === 'calH' ? 'horizontal' : 'vertical'} (extremo ${S.sel.end === 'a' ? '1' : '2'})`;
    $('selText').textContent = t; $('selOther').hidden = S.sel.ref === 'rr';
  }
  renderProtocol(); renderMeasTable(); renderQT(); renderLVH(); renderRhythm(); renderSummary();
  $('reportPreview').textContent = buildReport();
}
function renderImageList() {
  const box = $('imgList'); box.replaceChildren();
  if (!S.images.length) return;
  const t = document.createElement('table'); t.className = 'imgs';
  t.innerHTML = `<thead><tr><th></th>${S.workflow === 'leads' ? '<th>Derivación</th>' : ''}<th>Archivo</th><th>Calibración</th><th>Med.</th><th></th></tr></thead>`;
  const tb = t.createTBody();
  S.images.forEach((im, i) => {
    const tr = tb.insertRow(); if (i === S.cur) tr.className = 'selected';
    const go = Object.assign(document.createElement('button'), { textContent: i === S.cur ? '●' : 'Ver', title: 'Mostrar esta imagen' });
    go.onclick = () => { selectImage(i); updateAll(); };
    tr.insertCell().append(go);
    if (S.workflow === 'leads') {
      const sel = document.createElement('select'); sel.setAttribute('aria-label', 'Derivación de la imagen'); sel.className = 'leadsel';
      fillSelect(sel, [['', '—'], ...LEADS.map(l => [l, l])], im.lead || '');
      sel.onchange = () => {
        const other = S.images.find(o => o !== im && sel.value && o.lead === sel.value);
        if (other) { other.lead = null; toast(`${sel.value} estaba asignada a ${other.name}; ha quedado sin derivación`, true); }
        im.lead = sel.value || null; for (const m of S.meas) if (m.imageId === im.id && im.lead) m.lead = im.lead;
        if (S.rr.imageId === im.id && im.lead) S.rr.lead = im.lead; updateAll();
      };
      tr.insertCell().append(sel);
    }
    tr.insertCell().textContent = im.name + (im.type === 'pdf' ? ` · p. ${im.page}/${im.pageCount}` : '');
    const cal = calOf(im); tr.insertCell().innerHTML = cal ? `<span class="okc">✓ ${fmt(cal.pxPerMmX, 1)} px/mm</span>` : '<span class="pend">pendiente</span>';
    tr.insertCell().textContent = String(S.meas.filter(m => m.imageId === im.id).length);
    const del = Object.assign(document.createElement('button'), { textContent: '✕', className: 'danger', title: 'Quitar imagen y sus mediciones' });
    del.onclick = () => {
      if (S.meas.some(m => m.imageId === im.id) && del.dataset.confirm !== '1') { del.dataset.confirm = '1'; del.textContent = '¿Quitar?'; return; }
      clearImageMarks(im); S.images.splice(i, 1); im.pdf?.destroy?.();
      if (!S.images.length) { S.cur = -1; $('empty').hidden = false; } else selectImage(Math.min(i, S.images.length - 1));
      updateAll();
    };
    tr.insertCell().append(del);
  });
  const wrap = document.createElement('div'); wrap.className = 'tablewrap'; wrap.append(t); box.append(wrap);
  if (S.workflow === 'leads') {
    const missing = LEADS.filter(l => !S.images.some(im => im.lead === l));
    if (missing.length) box.append(Object.assign(document.createElement('p'), { className: 'muted', textContent: `Sin imagen: ${missing.join(', ')}` }));
  }
}
function renderMeasTable() {
  const tb = $('measTable').tBodies[0]; tb.replaceChildren();
  S.meas.forEach((m, i) => {
    const tr = tb.insertRow(); if (S.sel?.ref === 'meas' && S.sel.id === m.id) tr.className = 'selected';
    const v = valueOf(m);
    const typeSel = document.createElement('select'); fillSelect(typeSel, Object.keys(TYPES).map(k => [k, TYPES[k].short]), m.type); typeSel.title = TYPES[m.type].label;
    typeSel.onchange = () => { m.type = typeSel.value; updateAll(); };
    const leadSel = document.createElement('select'); fillSelect(leadSel, LEADS.map(l => [l, l]), m.lead);
    leadSel.onchange = () => { m.lead = leadSel.value; updateAll(); };
    const beat = Object.assign(document.createElement('input'), { type: 'number', min: 1, value: m.beat, inputMode: 'numeric' }); beat.style.width = '52px';
    beat.onchange = () => { m.beat = Math.max(1, +beat.value || 1); updateAll(); };
    const go = Object.assign(document.createElement('button'), { textContent: 'Ver', title: 'Seleccionar y centrar' });
    go.onclick = () => { const i2 = S.images.findIndex(x => x.id === m.imageId); if (i2 !== S.cur) selectImage(i2); S.sel = { ref: 'meas', id: m.id, end: 'b' }; centerOn(m.a, m.b); updateAll(); };
    const del = Object.assign(document.createElement('button'), { textContent: '✕', className: 'danger', title: 'Eliminar' });
    del.onclick = () => { S.meas = S.meas.filter(x => x !== m); if (S.sel?.id === m.id) S.sel = null; updateAll(); };
    for (const c of [String(i + 1), typeSel, leadSel, beat, v ? `${fmt(v.value, v.unit === 'ms' ? 0 : 2)} ${v.unit}` : 'sin calibrar', [go, del]]) {
      const td = tr.insertCell(); if (Array.isArray(c)) td.append(...c); else if (typeof c === 'string') td.textContent = c; else td.append(c);
    }
    tr.cells[4].className = 'num';
  });
  if (!S.meas.length) { const td = tb.insertRow().insertCell(); td.colSpan = 6; td.className = 'muted'; td.textContent = 'Sin mediciones.'; }
}
function centerOn(a, b) {
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2, W = stage.clientWidth, H = stage.clientHeight;
  const k = Math.max(view.scale, Math.min(8, 0.4 * Math.min(W / (Math.abs(b.x - a.x) + 40), H / (Math.abs(b.y - a.y) + 40))));
  Object.assign(view, { scale: k, ox: W / 2 - cx * k, oy: H / 2 - cy * k });
}

// ---------- agregados ----------
function meanOf(type, lead) {
  const vals = S.meas.filter(m => m.type === type && (!lead || m.lead === lead)).map(valueOf).filter(Boolean).map(v => v.value);
  return { value: mean(vals), n: vals.length };
}
/** Media por derivación y la derivación con el valor máximo. */
function maxAcrossLeads(type) {
  let best = { value: null, n: 0, lead: null };
  for (const l of LEADS) { const r = meanOf(type, l); if (r.n && (best.value === null || r.value > best.value)) best = { ...r, lead: l }; }
  return best;
}
function rhythmStats() {
  const cal = calOf(imgById(S.rr.imageId));
  if (!cal || S.rr.points.length < 3) return null;
  const rr = rrFromPoints(S.rr.points, cal); try { return { rr, ...rhythm(rr) }; } catch { return null; }
}
function qtInputs() {
  const sel = $('qtLead').value;
  const pick = type => sel === '__max' ? maxAcrossLeads(type) : { ...meanOf(type, sel || null), lead: sel || 'todas' };
  const QTa = pick('QT'), QRSa = pick('QRS'), RRm = meanOf('RR', null), rs = rhythmStats();
  let RRa = { value: null, n: 0, src: '' }; const src = $('rrSource').value;
  if ((src === 'auto' || src === 'rhythm') && rs) RRa = { value: rs.RR_mean, n: rs.n, src: 'tira de ritmo' };
  if ((src === 'meas' || (src === 'auto' && !rs)) && RRm.n) RRa = { ...RRm, src: 'mediciones RR' };
  const ov = id => { const v = $(id).value.trim(); return v === '' ? null : Number(v.replace(',', '.')); };
  return { QT: ov('qtQT') ?? QTa.value, QRS: ov('qtQRS') ?? QRSa.value, RR: ov('qtRR') ?? RRa.value,
    auto: { QT: QTa, QRS: QRSa, RR: RRa }, manual: { QT: ov('qtQT') !== null, QRS: ov('qtQRS') !== null, RR: ov('qtRR') !== null }, lead: sel };
}
let lastQT = null, lastLVH = null, lastAmp = null, lastRhythm = null;
function renderQT() {
  const I = qtInputs();
  const ph = a => a.n ? `auto ${fmt(a.value, 0)}${a.lead && a.lead !== 'todas' ? ' · ' + a.lead : ''} (n=${a.n})` : 'sin medición';
  $('qtQT').placeholder = ph(I.auto.QT); $('qtQRS').placeholder = ph(I.auto.QRS);
  $('qtRR').placeholder = I.auto.RR.n ? `auto ${fmt(I.auto.RR.value, 0)} (${I.auto.RR.src})` : 'sin medición';
  const out = $('qtOut'); lastQT = null;
  if (!Number.isFinite(I.QT) || !Number.isFinite(I.RR)) { out.innerHTML = '<div class="box">Se necesitan QT y RR (mida QT y RR o marque una tira de ritmo).</div>'; return; }
  try {
    const q = qtModule(I.QT, Number.isFinite(I.QRS) ? I.QRS : null, I.RR); lastQT = { inputs: I, result: q };
    const rows = [['FC', q.HR, 'lpm', '60 000 / RR'], ['QTc Bazett', q.QTc_Bazett, 'ms', 'QT / √RR'], ['QTc Fridericia', q.QTc_Fridericia, 'ms', 'QT / ∛RR'],
      ['QTc Framingham', q.QTc_Framingham, 'ms', 'QT + 154·(1 − RR)'], ['QTc Hodges', q.QTc_Hodges, 'ms', 'QT + 1,75·(FC − 60)']];
    if (q.JT !== undefined) rows.push(['JT', q.JT, 'ms', 'QT − QRS'], ['JTc Bazett', q.JTc_Bazett, 'ms', 'JT / √RR'], ['JTc Fridericia', q.JTc_Fridericia, 'ms', 'JT / ∛RR']);
    const src = a => a.lead && a.lead !== 'todas' ? ` (${a.lead})` : '';
    out.innerHTML = `<div class="small muted">QT ${fmt(I.QT, 0)} ms${I.manual.QT ? ' (manual)' : src(I.auto.QT)} · QRS ${fmt(I.QRS, 0)} ms${I.manual.QRS ? ' (manual)' : src(I.auto.QRS)} · RR ${fmt(I.RR, 0)} ms${I.manual.RR ? ' (manual)' : ' · ' + I.auto.RR.src}</div>`
      + table(['Parámetro', 'Valor', 'Fórmula'], rows.map(r => [r[0], `${fmt(r[1], 0)} ${r[2]}`, r[3]]))
      + (q.HR < 50 || q.HR > 100 ? '<div class="alert">FC fuera de 50–100 lpm: las correcciones divergen; compare varias fórmulas (Bazett sobrecorrige a FC altas).</div>' : '');
  } catch (e) { out.innerHTML = `<div class="alert">${esc(e.message)}</div>`; }
}
function amplitudes() {
  const amp = {}, n = {}; let sMax = null;
  for (const type of ['R', 'S']) for (const lead of LEADS) { const r = meanOf(type, lead); if (r.n) { amp[`${type}_${lead}`] = r.value; n[`${type}_${lead}`] = r.n; } }
  for (const lead of LEADS) { const v = amp['S_' + lead]; if (v !== undefined && (!sMax || v > sMax.mV)) sMax = { lead, mV: v }; }
  return { amp, n, sMax };
}
const LVH_NAMES = { sokolow: ['Sokolow-Lyon', 'S V1 y R V5/V6'], cornell: ['Voltaje de Cornell', 'R aVL y S V3'], cornellProduct: ['Producto de Cornell', 'R aVL, S V3 y QRS'],
  raVL: ['R en aVL', 'R aVL'], peguero: ['Peguero-Lo Presti', 'S V4 y S en el resto de derivaciones'], lewis: ['Índice de Lewis', 'R y S en I y III'] };
function renderLVH() {
  const { amp, n, sMax } = amplitudes(); lastAmp = { amp, n, sMax };
  const keys = Object.keys(amp);
  $('ampOut').innerHTML = keys.length ? table(['Amplitud', 'mV', 'mm (10 mm/mV)', 'n'], keys.map(k => [k.replace('_', ' '), fmt(amp[k], 2), fmt(amp[k] * 10, 1), String(n[k])]))
    : '<div class="box">Sin amplitudes R/S medidas.</div>';
  const qrs = qtInputs().QRS, sex = $('sex').value;
  const L = lvhModule(amp, { sex, qrs: Number.isFinite(qrs) ? qrs : null, femaleAdd: +$('femaleAdd').value, sMax });
  lastLVH = { sex, femaleAdd: +$('femaleAdd').value, qrs, result: L };
  const rows = Object.keys(LVH_NAMES).map(k => L[k]
    ? [esc(L[k].name), esc(L[k].formula), `${fmt(L[k].value, L[k].unit === 'mm·ms' ? 0 : 1)} ${L[k].unit}`, esc(L[k].threshold), L[k].met ? '<span class="met">supera umbral</span>' : 'no supera']
    : [LVH_NAMES[k][0], '—', '—', '—', `<span class="muted">falta ${LVH_NAMES[k][1]}</span>`]);
  $('lvhOut').innerHTML = table(['Índice', 'Fórmula', 'Valor', 'Umbral publicado', 'Comparación'], rows, true) + (L.peguero ? `<p class="small muted">${esc(L.peguero.note)}</p>` : '');
}
function renderRhythm() {
  const rs = rhythmStats(); lastRhythm = rs ? { lead: S.rr.lead, image: imgById(S.rr.imageId)?.name, ...rs } : null;
  const out = $('rrOut'), plot = $('rrPlot');
  $('rrWhere').textContent = S.rr.points.length ? `Serie en ${S.rr.lead || '—'} · imagen ${imgLabel(imgById(S.rr.imageId))}` : '';
  if (!rs) { out.innerHTML = `<div class="box">${S.rr.points.length} complejos marcados (mínimo 3, en una imagen calibrada).</div>`; plot.replaceChildren(); return; }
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
// Resumen por derivación
const SUM_COLS = [['P', 'P'], ['PR', 'PR'], ['QRS', 'QRS'], ['QT', 'QT'], ['RR', 'RR'], ['R', 'R'], ['S', 'S'], ['P_A', 'P amp'], ['T_A', 'T amp'], ['ST', 'ST']];
function summaryRows() {
  return LEADS.map(lead => ({ lead, cells: SUM_COLS.map(([t]) => ({ type: t, ...meanOf(t, lead) })) })).filter(r => r.cells.some(c => c.n));
}
function globals() {
  const rs = rhythmStats(), RRm = meanOf('RR', null);
  const RR = rs ? rs.RR_mean : RRm.value;
  return { HR: Number.isFinite(RR) ? 60000 / RR : null, RR, RRsrc: rs ? 'tira de ritmo' : (RRm.n ? 'mediciones RR' : ''),
    P: maxAcrossLeads('P'), PR: maxAcrossLeads('PR'), QRS: maxAcrossLeads('QRS'), QT: maxAcrossLeads('QT') };
}
function renderSummary() {
  const rows = summaryRows(), G = globals();
  const cell = c => c.n ? `${fmt(TYPES[c.type].kind === 't' ? c.value : c.value * 10, TYPES[c.type].kind === 't' ? 0 : 1)}${c.n > 1 ? `<sub>n=${c.n}</sub>` : ''}` : '';
  $('sumLeads').innerHTML = rows.length
    ? table(['Deriv.', ...SUM_COLS.map(([t, l]) => l + (TYPES[t].kind === 't' ? ' ms' : ' mm'))], rows.map(r => [r.lead, ...r.cells.map(cell)]), true)
      + '<p class="small muted">Media de los latidos medidos en cada derivación. Intervalos en ms; amplitudes en mm a 10 mm/mV.</p>'
    : '<div class="box">Aún no hay mediciones.</div>';
  const q = lastQT?.result;
  const gl = [
    ['Frecuencia cardiaca', G.HR ? `${fmt(G.HR, 0)} lpm (RR ${fmt(G.RR, 0)} ms · ${G.RRsrc})` : '—'],
    ['Onda P (máxima)', G.P.n ? `${fmt(G.P.value, 0)} ms (${G.P.lead})` : '—'],
    ['PR (máximo)', G.PR.n ? `${fmt(G.PR.value, 0)} ms (${G.PR.lead})` : '—'],
    ['QRS (más ancho)', G.QRS.n ? `${fmt(G.QRS.value, 0)} ms (${G.QRS.lead})` : '—'],
    ['QT (más largo)', G.QT.n ? `${fmt(G.QT.value, 0)} ms (${G.QT.lead})` : '—'],
    ['QTc Bazett / Fridericia', q ? `${fmt(q.QTc_Bazett, 0)} / ${fmt(q.QTc_Fridericia, 0)} ms` : '—'],
    ['QTc Framingham / Hodges', q ? `${fmt(q.QTc_Framingham, 0)} / ${fmt(q.QTc_Hodges, 0)} ms` : '—'],
    ['JT / JTc Bazett', q?.JT !== undefined ? `${fmt(q.JT, 0)} / ${fmt(q.JTc_Bazett, 0)} ms` : '—'],
    ...Object.values(lastLVH?.result || {}).map(r => [r.name, `${fmt(r.value, r.unit === 'mm·ms' ? 0 : 1)} ${r.unit} (umbral ${r.threshold}: ${r.met ? 'supera' : 'no supera'})`]),
  ];
  if (lastRhythm) gl.push(['Ritmo (descriptivo)', `RR ${fmt(lastRhythm.RR_min, 0)}–${fmt(lastRhythm.RR_max, 0)} ms · DE ${fmt(lastRhythm.SDRR, 1)} ms · CV ${fmt(lastRhythm.CV_pct, 1)} %`]);
  $('sumGlobal').innerHTML = table(['Parámetro', 'Valor'], gl);
  const pend = ITEMS.filter(it => !itemDone(it));
  $('sumPending').textContent = pend.length ? `Pendiente del protocolo: ${pend.map(it => it.kind === 'rhythm' ? 'tira de ritmo' : `${TYPES[it.type].short} ${it.lead}`).join(', ')}.` : 'Protocolo completo.';
}
function table(head, rows, html = false) {
  return `<div class="tablewrap"><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td${i ? ' class="num"' : ''}>${html ? c : esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

// ---------- exportación ----------
function session() {
  return {
    app: 'ECG Measurement Tool', version: VERSION, schema: 2, exported_at: new Date().toISOString(),
    disclaimer: 'Prototipo experimental no validado clínicamente. Sin diagnóstico.',
    workflow: S.workflow, workflow_label: S.workflow === 'sheet' ? 'Folio único de 12 derivaciones' : S.workflow === 'leads' ? 'Una imagen por derivación' : null,
    images: S.images.map(im => { const c = calOf(im); return {
      id: im.id, name: im.name, sha256: im.sha256, type: im.type, page: im.page, page_count: im.pageCount, lead: im.lead,
      working_width: im.img.width, working_height: im.img.height, source_width: im.src.width, source_height: im.src.height, rotation_deg: im.rot,
      layout: im.layout, coordinates: 'píxeles de la imagen de trabajo (tras rotación)',
      calibration: { horizontal_segment: im.calH, vertical_segment: im.calV, horizontal_mm: im.params.hMm, vertical_mm: im.params.vMm, speed_mm_s: im.params.speed, gain_mm_mV: im.params.gain,
        px_per_mm_x: c?.pxPerMmX ?? null, px_per_mm_y: c?.pxPerMmY ?? null, ms_per_px: c?.msPerPx ?? null, mV_per_px: c?.mvPerPx ?? null, warnings: c?.warnings ?? [] } }; }),
    measurements: S.meas.map((m, i) => { const v = valueOf(m); return { n: i + 1, id: m.id, image_id: m.imageId, image: imgById(m.imageId)?.name, protocol_item: m.item, type: m.type, label: TYPES[m.type].label, lead: m.lead, beat: m.beat, a: m.a, b: m.b, value: v?.value ?? null, unit: v?.unit ?? null, mm_at_10mm_mV: v?.mm10 ?? null }; }),
    protocol: ITEMS.map(it => ({ id: it.id, label: it.label, done: !!itemDone(it) })),
    summary_by_lead: summaryRows().map(r => ({ lead: r.lead, ...Object.fromEntries(r.cells.filter(c => c.n).map(c => [c.type, { mean: c.value, unit: TYPES[c.type].kind === 't' ? 'ms' : 'mV', n: c.n }])) })),
    globals: globals(),
    rhythm_strip: { image_id: S.rr.imageId, lead: S.rr.lead, points: [...S.rr.points].sort((a, b) => a.x - b.x), result: lastRhythm },
    qt: lastQT && { inputs: { QT: lastQT.inputs.QT, QRS: lastQT.inputs.QRS, RR: lastQT.inputs.RR, source: lastQT.inputs.lead === '__max' ? 'derivación con valor máximo' : (lastQT.inputs.lead || 'media de todas'), manual: lastQT.inputs.manual, rr_source: lastQT.inputs.auto.RR.src }, result: lastQT.result },
    voltage: { amplitudes_mV: lastAmp?.amp, n: lastAmp?.n, deepest_S: lastAmp?.sMax, reference_sex: lastLVH?.sex, female_add_mm: lastLVH?.femaleAdd, qrs_ms: lastLVH?.qrs, indices: lastLVH?.result },
  };
}
function buildReport() {
  const L = [], G = globals();
  L.push('INFORME CUANTITATIVO DE ECG — ECG Measurement Tool ' + VERSION);
  L.push('Prototipo experimental no validado clínicamente. Valores descriptivos, sin diagnóstico.');
  L.push('Fecha: ' + new Date().toLocaleString('es-ES'));
  L.push('Flujo: ' + (S.workflow === 'sheet' ? 'folio único de 12 derivaciones' : S.workflow === 'leads' ? 'una imagen por derivación' : 'no definido'));
  L.push(''); L.push('IMÁGENES Y CALIBRACIÓN');
  if (!S.images.length) L.push('  (ninguna)');
  for (const im of S.images) {
    const c = calOf(im);
    L.push(`  - ${imgLabel(im)} · rotación ${fmt(im.rot, 1)}° · ${c ? `${fmt(c.speed, 1)} mm/s, ${fmt(c.gain, 0)} mm/mV, ${fmt(c.pxPerMmX, 2)}/${fmt(c.pxPerMmY, 2)} px/mm (H/V)` : 'sin calibrar'}${im.layout ? ` · plantilla ${LAYOUTS[im.layout.kind].label}` : ''} · SHA-256 ${im.sha256?.slice(0, 16) ?? 'n/d'}…`);
    c?.warnings.forEach(w => L.push('      ⚠ ' + w));
  }
  L.push(''); L.push('VALORES GLOBALES');
  const gv = (x, u = 'ms') => x.n ? `${fmt(x.value, 0)} ${u} (${x.lead})` : '—';
  L.push(`  FC ${G.HR ? fmt(G.HR, 0) + ' lpm (' + G.RRsrc + ')' : '—'} · P ${gv(G.P)} · PR ${gv(G.PR)} · QRS ${gv(G.QRS)} · QT ${gv(G.QT)}`);
  if (lastQT) {
    const q = lastQT.result, I = lastQT.inputs;
    L.push(`  QT usado ${fmt(I.QT, 0)} ms · QRS ${fmt(I.QRS, 0)} ms · RR ${fmt(I.RR, 0)} ms (FC ${fmt(q.HR, 1)} lpm)`);
    L.push(`  QTc Bazett ${fmt(q.QTc_Bazett, 0)} · Fridericia ${fmt(q.QTc_Fridericia, 0)} · Framingham ${fmt(q.QTc_Framingham, 0)} · Hodges ${fmt(q.QTc_Hodges, 0)} ms`);
    if (q.JT !== undefined) L.push(`  JT ${fmt(q.JT, 0)} ms · JTc (Bazett, JT/√RR) ${fmt(q.JTc_Bazett, 0)} ms · JTc (Fridericia, JT/∛RR) ${fmt(q.JTc_Fridericia, 0)} ms`);
  }
  const rows = summaryRows();
  if (rows.length) {
    L.push(''); L.push('MEDICIONES POR DERIVACIÓN (media de latidos; intervalos en ms, amplitudes en mm a 10 mm/mV)');
    for (const r of rows) L.push(`  ${r.lead.padEnd(4)} ` + r.cells.filter(c => c.n).map(c => `${TYPES[c.type].short} ${fmt(TYPES[c.type].kind === 't' ? c.value : c.value * 10, TYPES[c.type].kind === 't' ? 0 : 1)}${c.n > 1 ? ` (n=${c.n})` : ''}`).join(' · '));
  }
  if (lastLVH && Object.keys(lastLVH.result).length) {
    L.push(''); L.push(`ÍNDICES DE VOLTAJE (umbrales de referencia: ${lastLVH.sex === 'F' ? 'mujer' : 'varón'})`);
    for (const r of Object.values(lastLVH.result)) L.push(`  ${r.name} [${r.formula}]: ${fmt(r.value, r.unit === 'mm·ms' ? 0 : 1)} ${r.unit} · umbral ${r.threshold} · ${r.met ? 'supera' : 'no supera'}`);
    L.push('  Los índices de voltaje no equivalen a hipertrofia ventricular anatómica.');
  }
  if (lastRhythm) {
    const r = lastRhythm; L.push(''); L.push(`TIRA DE RITMO (${r.lead})`);
    L.push(`  RR (ms): ${r.rr.map(x => fmt(x, 0)).join(', ')}`);
    L.push(`  RR medio ${fmt(r.RR_mean, 0)} ms · FC media ${fmt(r.HR_mean, 1)} (mín ${fmt(r.HR_min, 1)}, máx ${fmt(r.HR_max, 1)}) lpm · DE ${fmt(r.SDRR, 1)} ms · CV ${fmt(r.CV_pct, 1)} % · RMSSD ${fmt(r.RMSSD, 1)} ms`);
    L.push('  Estadística descriptiva; no es diagnóstico de arritmia ni análisis validado de VFC.');
  }
  const pend = ITEMS.filter(it => !itemDone(it));
  L.push(''); L.push(pend.length ? `PROTOCOLO: ${ITEMS.length - pend.length}/${ITEMS.length} completados. Pendiente: ${pend.map(it => it.kind === 'rhythm' ? 'tira de ritmo' : `${TYPES[it.type].short} ${it.lead}`).join(', ')}` : `PROTOCOLO: completo (${ITEMS.length}/${ITEMS.length})`);
  L.push(''); L.push('DETALLE DE MEDICIONES');
  if (!S.meas.length) L.push('  (ninguna)');
  S.meas.forEach((m, i) => { const v = valueOf(m); L.push(`  ${String(i + 1).padStart(2)}. ${TYPES[m.type].label} · ${m.lead} · latido ${m.beat}: ${v ? fmt(v.value, v.unit === 'ms' ? 0 : 2) + ' ' + v.unit : 'n/d'}${S.workflow === 'leads' ? ' · ' + (imgById(m.imageId)?.name ?? '') : ''}`); });
  return L.join('\n');
}
function download(name, blob) {
  const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
const baseName = () => S.workflow === 'leads' ? 'ecg_derivaciones' : (S.images[0]?.name || 'ecg').replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '_');
function csv() {
  const rows = [['n', 'parametro', 'tipo', 'derivacion', 'latido', 'valor', 'unidad', 'mm_10mm_mV', 'imagen', 'x1_px', 'y1_px', 'x2_px', 'y2_px', 'velocidad_mm_s', 'ganancia_mm_mV', 'px_mm_h', 'px_mm_v', 'rotacion_deg', 'imagen_sha256']];
  S.meas.forEach((m, i) => { const v = valueOf(m), im = imgById(m.imageId), c = calOf(im);
    rows.push([i + 1, TYPES[m.type].label, m.type, m.lead, m.beat, v?.value?.toFixed(3), v?.unit, v?.mm10?.toFixed(2), im?.name, m.a.x.toFixed(2), m.a.y.toFixed(2), m.b.x.toFixed(2), m.b.y.toFixed(2), c?.speed, c?.gain, c?.pxPerMmX.toFixed(4), c?.pxPerMmY.toFixed(4), im?.rot, im?.sha256]); });
  if (lastRhythm) { const im = imgById(S.rr.imageId), c = calOf(im); lastRhythm.rr.forEach((r, i) => rows.push([`RR${i + 1}`, 'RR tira de ritmo', 'RR_strip', S.rr.lead, i + 1, r.toFixed(3), 'ms', '', im?.name, '', '', '', '', c?.speed, c?.gain, c?.pxPerMmX.toFixed(4), c?.pxPerMmY.toFixed(4), im?.rot, im?.sha256])); }
  return '﻿' + rows.map(r => r.map(csvEscape).join(';')).join('\r\n');
}
function csvSummary() {
  const head = ['derivacion', ...SUM_COLS.flatMap(([t]) => [`${t}_${TYPES[t].kind === 't' ? 'ms' : 'mm'}`, `${t}_n`])];
  const rows = LEADS.map(lead => [lead, ...SUM_COLS.flatMap(([t]) => { const r = meanOf(t, lead); return r.n ? [(TYPES[t].kind === 't' ? r.value : r.value * 10).toFixed(TYPES[t].kind === 't' ? 1 : 2), r.n] : ['', 0]; })]);
  return '﻿' + [head, ...rows].map(r => r.map(csvEscape).join(';')).join('\r\n');
}
function needData() { if (!cur()) throw new Error('Abra primero un ECG'); }
$('copyReport').onclick = guard(async () => {
  const t = buildReport();
  try { await navigator.clipboard.writeText(t); toast('Informe copiado al portapapeles'); }
  catch { const ta = Object.assign(document.createElement('textarea'), { value: t }); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('Informe copiado'); }
});
$('dlTxt').onclick = guard(() => { needData(); download(baseName() + '_informe.txt', new Blob([buildReport()], { type: 'text/plain;charset=utf-8' })); });
$('dlJson').onclick = guard(() => { needData(); download(baseName() + '_sesion.json', new Blob([JSON.stringify(session(), null, 2)], { type: 'application/json' })); });
$('dlCsv').onclick = guard(() => { needData(); download(baseName() + '_mediciones.csv', new Blob([csv()], { type: 'text/csv;charset=utf-8' })); });
$('dlCsvSum').onclick = guard(() => { needData(); download(baseName() + '_resumen_derivaciones.csv', new Blob([csvSummary()], { type: 'text/csv;charset=utf-8' })); });
$('dlPng').onclick = guard(async () => {
  needData(); const im = cur();
  const c = document.createElement('canvas'); c.width = im.img.width; c.height = im.img.height; const g = c.getContext('2d');
  g.drawImage(im.img, 0, 0);
  const k = Math.max(1, Math.min(im.img.width, im.img.height) / 900); const sel = S.sel; S.sel = null; drawOverlay(g, im, p => p, k); S.sel = sel;
  g.font = `${14 * k}px system-ui,sans-serif`; g.fillStyle = 'rgba(255,255,255,.9)'; g.fillRect(0, 0, 640 * k, 22 * k); g.fillStyle = '#b3261e';
  g.fillText('Prototipo experimental no validado clínicamente · ECG Measurement Tool', 6 * k, 16 * k);
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  download(baseName() + (S.workflow === 'leads' && im.lead ? '_' + im.lead : '') + '_mediciones.png', blob);
});
$('loadJson').onchange = guard(async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return; needData();
  const d = JSON.parse(await f.text());
  const imgs = d.schema === 2 ? d.images : [{ id: 'legacy', sha256: d.file?.sha256, page: d.file?.page, rotation_deg: d.image?.rotation_deg, calibration: d.calibration }];
  if (d.workflow && d.workflow !== S.workflow) throw new Error(`La sesión es del flujo «${d.workflow_label}». Cambie de flujo y abra las mismas imágenes.`);
  const map = new Map(); let missing = 0;
  for (const si of imgs) {
    const im = S.images.find(x => x.sha256 && x.sha256 === si.sha256) || (S.images.length === 1 && imgs.length === 1 && !si.sha256 ? S.images[0] : null);
    if (!im) { missing++; continue; }
    if (im.type === 'pdf' && si.page && si.page !== im.page) await renderPdfPage(im, si.page);
    im.rot = si.rotation_deg || 0; rebuildWorking(im); im.view = null;
    const c = si.calibration || {};
    im.params = { hMm: c.horizontal_mm || 10, vMm: c.vertical_mm || 10, speed: c.speed_mm_s || 25, gain: c.gain_mm_mV || 10 };
    im.calH = c.horizontal_segment || null; im.calV = c.vertical_segment || null; im.layout = si.layout || null;
    if (si.lead) im.lead = si.lead;
    S.meas = S.meas.filter(m => m.imageId !== im.id); map.set(si.id, im);
  }
  const ms = d.schema === 2 ? d.measurements : (d.measurements || []).map(m => ({ ...m, image_id: 'legacy' }));
  for (const m of ms) { const im = map.get(m.image_id); if (im && TYPES[m.type]) S.meas.push({ id: m.id || uid(), imageId: im.id, type: m.type, lead: m.lead, beat: m.beat, a: { ...m.a }, b: { ...m.b }, item: m.protocol_item || null }); }
  const rsi = map.get(d.schema === 2 ? d.rhythm_strip?.image_id : 'legacy');
  if (rsi) S.rr = { imageId: rsi.id, lead: d.rhythm_strip?.lead || 'II', points: (d.rhythm_strip?.points || []).map(p => ({ x: p.x, y: p.y, id: p.id || uid() })) };
  selectImage(S.cur); updateAll();
  toast(missing ? `Sesión restaurada parcialmente: faltan ${missing} imagen(es) (ábralas y vuelva a cargar el JSON)` : 'Sesión restaurada', !!missing);
});

// ---------- controles ----------
fillSelect($('mType'), Object.entries(TYPES).map(([k, t]) => [k, t.label]), 'QT');
fillSelect($('mLead'), LEADS.map(l => [l, l]), 'II');
fillSelect($('rLead'), LEADS.map(l => [l, l]), 'II');
fillSelect($('layoutKind'), Object.entries(LAYOUTS).map(([k, v]) => [k, v.label]), '3x4r');
for (const l of LEADS) $('qtLead').add(new Option(l, l));
for (const b of document.querySelectorAll('#modes button')) b.onclick = () => {
  if (!cur()) { toast('Abra primero un ECG', true); return; }
  const m = b.dataset.mode;
  if (m === 'measure' && S.item?.kind === 'rhythm') S.item = null;
  if (m === 'rhythm' && S.item && S.item.kind !== 'rhythm') S.item = null;
  setMode(m);
  const tab = { calH: 'cal', calV: 'cal', layout: 'cal', measure: S.item ? 'proto' : 'meas', rhythm: 'rr' }[m]; if (tab) showTab(tab);
  renderProtocol();
};
for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => showTab(b.dataset.tab);
function chooseWorkflow(w) {
  if (S.workflow === w) return;
  const btns = [...document.querySelectorAll(`[data-wf=${w}]`)];
  if (S.images.length && !btns.some(b => b.dataset.confirm === '1')) {
    btns.forEach(b => b.dataset.confirm = '1'); toast('Cambiar de flujo inicia un estudio nuevo y descarta lo actual. Pulse otra vez para confirmar.', true);
    setTimeout(() => btns.forEach(b => delete b.dataset.confirm), 5000); return;
  }
  btns.forEach(b => delete b.dataset.confirm); resetStudy(); S.workflow = w; $('empty').hidden = false; showTab('file'); setMode('pan');
  $('emptyText').innerHTML = w === 'sheet' ? 'Abra la fotografía o el PDF del folio con las 12 derivaciones.' : 'Añada una fotografía (o PDF) por derivación. Si el nombre del archivo contiene la derivación (p. ej. <i>V1.jpg</i>), se asigna sola.';
  updateAll();
}
for (const b of document.querySelectorAll('[data-wf]')) b.onclick = () => chooseWorkflow(b.dataset.wf);
$('file').onchange = guard(async e => { const files = [...e.target.files]; e.target.value = ''; await addFiles(files); });
$('emptyOpen').onclick = () => $('file').click();
$('renderPage').onclick = guard(async () => { const im = cur(); if (!im?.pdf) return; await renderPdfPage(im, +$('page').value); rebuildWorking(im); im.view = null; fitView(); updateAll(); });
$('page').onchange = $('renderPage').onclick;
async function fetchFile(path) { const r = await fetch(path); if (!r.ok) throw new Error('Ejemplo no disponible'); return new File([await r.blob()], path.split('/').pop(), { type: 'image/png' }); }
$('loadSample').onclick = guard(async () => {
  if (!S.workflow) chooseWorkflow('sheet');
  if (S.workflow === 'sheet') await addFiles([await fetchFile('samples/sheet_12lead.png')]);
  else await addFiles(await Promise.all(LEADS.filter(l => !S.images.some(i => i.lead === l)).map(l => fetchFile(`samples/leads/${l}.png`))));
});
$('zoomIn').onclick = () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, 1.4);
$('zoomOut').onclick = () => zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, 1 / 1.4);
$('fit').onclick = fitView;
$('rotL').onclick = () => setRotation((cur()?.rot ?? 0) - 90);
$('rotR').onclick = () => setRotation((cur()?.rot ?? 0) + 90);
$('fine').oninput = () => { const im = cur(); if (!im) return; const f = ((im.rot % 90) + 90 + 45) % 90 - 45; setRotation(Math.round((im.rot - f) / 90) * 90 + +$('fine').value); };
for (const id of ['hMm', 'vMm', 'speed', 'gain']) $(id).addEventListener('input', () => { const im = cur(); if (im) { const v = +$(id).value; if (v > 0) im.params[id] = v; } updateAll(); });
$('applyParamsAll').onclick = () => { const im = cur(); if (!im) return; for (const o of S.images) { o.params.speed = im.params.speed; o.params.gain = im.params.gain; } updateAll(); toast('Velocidad y ganancia aplicadas a todas las imágenes'); };
$('layoutKind').onchange = () => { const im = cur(); if (im?.layout) { im.layout.kind = $('layoutKind').value; updateAll(); } };
$('layoutClear').onclick = () => { const im = cur(); if (im) { im.layout = null; updateAll(); } };
for (const id of ['qtLead', 'rrSource', 'qtQT', 'qtQRS', 'qtRR', 'sex', 'femaleAdd']) $(id).addEventListener('input', updatePanels);
$('rLead').onchange = () => { S.rr.lead = $('rLead').value; updatePanels(); };
$('rrUndo').onclick = () => { S.rr.points.pop(); if (!S.rr.points.length) S.rr.imageId = null; updateAll(); };
$('rrClear').onclick = () => { S.rr = { imageId: null, points: [], lead: S.rr.lead }; updateAll(); };
$('clearMeas').onclick = () => { if (!S.meas.length) return; S.meas = []; S.sel = null; updateAll(); toast('Mediciones borradas'); };
$('protoStart').onclick = () => activate(ITEMS.find(x => !itemDone(x)) || ITEMS[0]);
$('protoStop').onclick = () => { S.item = null; setMode('pan'); renderProtocol(); };
for (const b of document.querySelectorAll('[data-nudge]')) b.onclick = () => nudge(...b.dataset.nudge.split(',').map(Number));
function nudge(dx, dy) { const p = pointOfSel(); if (!p) return; const step = Math.max(0.25, 1 / view.scale); p.x += dx * step; p.y += dy * step; updateAll(); }
$('selOther').onclick = () => { if (S.sel && S.sel.ref !== 'rr') { S.sel.end = S.sel.end === 'a' ? 'b' : 'a'; updateAll(); } };
$('selDelete').onclick = deleteSel;
function deleteSel() {
  if (!S.sel) return;
  if (S.sel.ref === 'meas') S.meas = S.meas.filter(m => m.id !== S.sel.id);
  else if (S.sel.ref === 'rr') { S.rr.points = S.rr.points.filter(p => p.id !== S.sel.id); if (!S.rr.points.length) S.rr.imageId = null; }
  else { const im = imgById(S.sel.id); if (im) im[S.sel.ref] = null; }
  S.sel = null; updateAll();
}
document.addEventListener('keydown', e => {
  if (e.target.matches('input,select,textarea')) return;
  const k = e.key;
  if (k === 'Escape') { S.pending = null; S.sel = null; updateAll(); }
  else if ((k === 'Delete' || k === 'Backspace') && S.sel) { e.preventDefault(); deleteSel(); }
  else if (k.startsWith('Arrow') && S.sel) { e.preventDefault(); const f = e.shiftKey ? 5 : 1; nudge(f * ((k === 'ArrowRight') - (k === 'ArrowLeft')), f * ((k === 'ArrowDown') - (k === 'ArrowUp'))); }
});
new ResizeObserver(() => { const had = cur() && canvas.width; resizeCanvas(); if (!had) fitView(); }).observe(stage);
setMode('pan'); showTab('file'); updatePanels();

// Interfaz mínima de solo lectura para las pruebas automatizadas de navegador.
window.__ecgTest = { toScreen, toImage, state: () => S, view, cur, session, buildReport, csv, csvSummary };
