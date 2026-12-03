// ECG Measurement Tool — núcleo matemático (sin dependencias, sin E/S).
// Todas las coordenadas están en píxeles de la imagen de trabajo (no de pantalla),
// por lo que los resultados son independientes del zoom.
// Unidades: tiempo en ms, amplitud en mV, distancias de papel en mm.

export const SPEEDS = [12.5, 25, 50];
export const GAINS = [5, 10, 20];

const finitePos = x => Number.isFinite(x) && x > 0;
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

/**
 * Calibración a partir de dos segmentos marcados sobre la cuadrícula.
 * h: {a,b} segmento horizontal que abarca hMm milímetros.
 * v: {a,b} segmento vertical que abarca vMm milímetros.
 * Devuelve píxeles por mm en cada eje y advertencias.
 */
export function calibrate(h, v, hMm, vMm, speed, gain) {
  if (!h || !v) throw new Error('Faltan los segmentos de calibración');
  if (![hMm, vMm, speed, gain].every(finitePos)) throw new Error('Parámetros de calibración inválidos');
  const hPx = dist(h.a, h.b), vPx = dist(v.a, v.b);
  if (hPx < 5 || vPx < 5) throw new Error('Segmentos de calibración demasiado cortos');
  const pxPerMmX = hPx / hMm, pxPerMmY = vPx / vMm;
  const warnings = [];
  const tiltH = Math.atan2(h.b.y - h.a.y, h.b.x - h.a.x) * 180 / Math.PI;
  const tiltHn = Math.abs(((tiltH + 90) % 180 + 180) % 180 - 90); // desviación respecto a la horizontal
  const tiltV = Math.atan2(v.b.x - v.a.x, v.b.y - v.a.y) * 180 / Math.PI;
  const tiltVn = Math.abs(((tiltV + 90) % 180 + 180) % 180 - 90);
  if (tiltHn > 2) warnings.push(`El segmento horizontal está inclinado ${tiltHn.toFixed(1)}°: enderece la imagen con la rotación fina.`);
  if (tiltVn > 2) warnings.push(`El segmento vertical está inclinado ${tiltVn.toFixed(1)}°: posible imagen girada o en perspectiva.`);
  const ratio = pxPerMmX / pxPerMmY;
  if (Math.abs(ratio - 1) > 0.05) warnings.push(`La escala horizontal y la vertical difieren un ${(Math.abs(ratio - 1) * 100).toFixed(1)} %: posible deformación, perspectiva o error al marcar.`);
  if (Math.min(pxPerMmX, pxPerMmY) < 4) warnings.push('Resolución baja (< 4 px/mm): la precisión de las mediciones será limitada.');
  if (hMm < 5 || vMm < 5) warnings.push('Calibre sobre al menos 5 mm (idealmente 10–25 mm) para reducir el error.');
  if (!SPEEDS.includes(speed)) warnings.push('Velocidad no estándar.');
  if (!GAINS.includes(gain)) warnings.push('Ganancia no estándar.');
  return { pxPerMmX, pxPerMmY, speed, gain, hMm, vMm, warnings,
    msPerPx: 1000 / (pxPerMmX * speed), mvPerPx: 1 / (pxPerMmY * gain) };
}

/** Distancia horizontal en ms entre dos puntos. */
export const intervalMs = (a, b, cal) => Math.abs(b.x - a.x) / cal.pxPerMmX / cal.speed * 1000;
/** Distancia vertical en mV entre dos puntos (independiente de la ganancia de registro). */
export const amplitudeMv = (a, b, cal) => Math.abs(b.y - a.y) / cal.pxPerMmY / cal.gain;
/** mV → mm a ganancia estándar de 10 mm/mV. */
export const mmAt10 = mv => mv * 10;

export function measurePair(a, b, cal) {
  return { ms: intervalMs(a, b, cal), mV: amplitudeMv(a, b, cal),
    mmH: Math.abs(b.x - a.x) / cal.pxPerMmX, mmV: Math.abs(b.y - a.y) / cal.pxPerMmY };
}

/**
 * Correcciones del QT. QT, QRS, RR en ms.
 * Bazett: QT/√RR(s). Fridericia: QT/∛RR(s). Framingham (Sagie 1992): QT + 154·(1−RR s).
 * Hodges: QT + 1,75·(FC−60). JT = QT − QRS. JTc: misma corrección aplicada al JT.
 */
export function qtModule(QT, QRS, RR) {
  if (![QT, RR].every(finitePos)) throw new Error('QT y RR deben ser positivos');
  const s = RR / 1000, HR = 60 / s;
  const out = { QT, RR, HR,
    QTc_Bazett: QT / Math.sqrt(s),
    QTc_Fridericia: QT / Math.cbrt(s),
    QTc_Framingham: QT + 154 * (1 - s),
    QTc_Hodges: QT + 1.75 * (HR - 60) };
  if (QRS !== null && QRS !== undefined && QRS !== '') {
    if (!finitePos(QRS) || QRS >= QT) throw new Error('QRS debe ser positivo y menor que el QT');
    const JT = QT - QRS;
    Object.assign(out, { QRS, JT, JTc_Bazett: JT / Math.sqrt(s), JTc_Fridericia: JT / Math.cbrt(s) });
  }
  return out;
}

/**
 * Índices de voltaje para crecimiento ventricular izquierdo.
 * amp: amplitudes absolutas en mV con claves R_I, S_I, R_III, S_III, R_aVL, S_V1, S_V3, S_V4, R_V5, R_V6 …
 * sMax: {lead, mV} S más profunda medida (para Peguero-Lo Presti).
 * qrs: duración QRS en ms (producto de Cornell). sex: 'M'|'F'. femaleAdd: mm añadidos en mujeres (6 Molloy/LIFE, 8 Okin).
 * Cada índice se calcula solo si están todas sus entradas. No emite diagnóstico.
 */
export function lvhModule(amp, { sex = 'M', qrs = null, femaleAdd = 6, sMax = null } = {}) {
  if (!['M', 'F'].includes(sex)) throw new Error('Sexo de referencia inválido');
  const has = (...k) => k.every(x => Number.isFinite(amp[x]) && amp[x] >= 0);
  const r = {};
  const mm = mv => mv * 10;
  if (has('S_V1') && (has('R_V5') || has('R_V6'))) {
    const rv = Math.max(has('R_V5') ? amp.R_V5 : 0, has('R_V6') ? amp.R_V6 : 0);
    const v = mm(amp.S_V1 + rv);
    r.sokolow = { name: 'Sokolow-Lyon', formula: 'SV1 + máx(RV5, RV6)', value: v, unit: 'mm', threshold: '≥ 35 mm', met: v >= 35 };
  }
  if (has('R_aVL', 'S_V3')) {
    const v = mm(amp.R_aVL + amp.S_V3), t = sex === 'F' ? 20 : 28;
    r.cornell = { name: 'Voltaje de Cornell', formula: 'RaVL + SV3', value: v, unit: 'mm', threshold: `> ${t} mm (${sex === 'F' ? 'mujer' : 'varón'})`, met: v > t };
    if (finitePos(qrs)) {
      const p = (v + (sex === 'F' ? femaleAdd : 0)) * qrs;
      r.cornellProduct = { name: 'Producto voltaje-duración de Cornell', formula: `(RaVL + SV3${sex === 'F' ? ` + ${femaleAdd} mm` : ''}) × QRS`, value: p, unit: 'mm·ms', threshold: '≥ 2440 mm·ms', met: p >= 2440 };
    }
  }
  if (has('R_aVL')) {
    const v = mm(amp.R_aVL);
    r.raVL = { name: 'R en aVL', formula: 'RaVL', value: v, unit: 'mm', threshold: '≥ 11 mm', met: v >= 11 };
  }
  if (has('S_V4') && sMax && Number.isFinite(sMax.mV)) {
    const sd = Math.max(sMax.mV, amp.S_V4);
    const sdLead = sMax.mV >= amp.S_V4 ? sMax.lead : 'V4';
    const total = sdLead === 'V4' ? 2 * amp.S_V4 : sd + amp.S_V4; // si la S más profunda es V4, se duplica SV4
    const v = mm(total), t = sex === 'F' ? 23 : 28;
    r.peguero = { name: 'Peguero-Lo Presti', formula: `SD (${sdLead}) + SV4`, value: v, unit: 'mm', threshold: `≥ ${t} mm (${sex === 'F' ? 'mujer' : 'varón'})`, met: v >= t,
      note: 'SD = S más profunda entre las derivaciones medidas; requiere medir la S en las 12 derivaciones.' };
  }
  if (has('R_I', 'S_I', 'R_III', 'S_III')) {
    const v = mm((amp.R_I + amp.S_III) - (amp.R_III + amp.S_I));
    r.lewis = { name: 'Índice de Lewis', formula: '(RI + SIII) − (RIII + SI)', value: v, unit: 'mm', threshold: '≥ 17 mm', met: v >= 17 };
  }
  return r;
}

/** Intervalos RR (ms) a partir de una secuencia de puntos R ordenada por x. */
export function rrFromPoints(points, cal) {
  const p = [...points].sort((a, b) => a.x - b.x);
  return p.slice(1).map((q, i) => intervalMs(p[i], q, cal));
}

/** Estadística descriptiva de RR. Requiere ≥ 2 intervalos (≥ 3 complejos). */
export function rhythm(rr) {
  if (!Array.isArray(rr) || rr.length < 2 || rr.some(x => !finitePos(x))) throw new Error('Marque al menos tres complejos QRS consecutivos');
  const n = rr.length, mean = rr.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rr.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  const diffs = rr.slice(1).map((x, i) => x - rr[i]);
  return { n, RR_mean: mean, RR_min: Math.min(...rr), RR_max: Math.max(...rr),
    HR_mean: 60000 / mean, HR_min: 60000 / Math.max(...rr), HR_max: 60000 / Math.min(...rr),
    SDRR: sd, CV_pct: 100 * sd / mean,
    RMSSD: Math.sqrt(diffs.reduce((a, b) => a + b * b, 0) / diffs.length) };
}

/** Rota un punto alrededor del centro de una imagen w×h y lo lleva al lienzo rotado W×H. */
export function rotatePoint(p, deg, w, h, W, H) {
  const t = deg * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
  const dx = p.x - w / 2, dy = p.y - h / 2;
  return { x: W / 2 + dx * c - dy * s, y: H / 2 + dx * s + dy * c };
}
export function rotatedSize(w, h, deg) {
  const t = deg * Math.PI / 180, c = Math.abs(Math.cos(t)), s = Math.abs(Math.sin(t));
  return { W: Math.round(w * c + h * s), H: Math.round(w * s + h * c) };
}

export const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

export function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---------- Plantillas de folio de 12 derivaciones ----------
export const LEADS = ['I', 'II', 'III', 'aVR', 'aVL', 'aVF', 'V1', 'V2', 'V3', 'V4', 'V5', 'V6'];
export const LAYOUTS = {
  '3x4': { label: '3 × 4', rows: [['I', 'aVR', 'V1', 'V4'], ['II', 'aVL', 'V2', 'V5'], ['III', 'aVF', 'V3', 'V6']] },
  '3x4r': { label: '3 × 4 + tira de ritmo (II)', rows: [['I', 'aVR', 'V1', 'V4'], ['II', 'aVL', 'V2', 'V5'], ['III', 'aVF', 'V3', 'V6'], ['II']] },
  '6x2': { label: '6 × 2', rows: [['I', 'V1'], ['II', 'V2'], ['III', 'V3'], ['aVR', 'V4'], ['aVL', 'V5'], ['aVF', 'V6']] },
  '6x2r': { label: '6 × 2 + tira de ritmo (II)', rows: [['I', 'V1'], ['II', 'V2'], ['III', 'V3'], ['aVR', 'V4'], ['aVL', 'V5'], ['aVF', 'V6'], ['II']] },
};
const rectOf = L => ({ x0: Math.min(L.a.x, L.b.x), x1: Math.max(L.a.x, L.b.x), y0: Math.min(L.a.y, L.b.y), y1: Math.max(L.a.y, L.b.y) });
/** Celdas de la plantilla {lead,row,col,x0,y0,x1,y1,rhythm}. L = {kind, a, b} (esquinas del bloque). Filas de igual altura. */
export function layoutCells(L) {
  const def = LAYOUTS[L?.kind]; if (!def) return [];
  const r = rectOf(L), h = (r.y1 - r.y0) / def.rows.length, out = [];
  def.rows.forEach((row, i) => { const w = (r.x1 - r.x0) / row.length;
    row.forEach((lead, j) => out.push({ lead, row: i, col: j, x0: r.x0 + j * w, x1: r.x0 + (j + 1) * w, y0: r.y0 + i * h, y1: r.y0 + (i + 1) * h, rhythm: row.length === 1 })); });
  return out;
}
/** Derivación en el punto p según la plantilla, o null si queda fuera. */
export function leadAt(L, p) {
  const c = layoutCells(L).find(c => p.x >= c.x0 && p.x < c.x1 && p.y >= c.y0 && p.y < c.y1);
  return c ? c.lead : null;
}
/** Detecta la derivación en un nombre de archivo (p. ej. "ecg_aVL.jpg", "V5 foto.png", "DII.jpeg"). */
export function leadFromName(name) {
  const base = String(name).replace(/\.[^.]+$/, '');
  const m = base.match(/(?:^|[^a-z0-9])(a?v[rlf]|v[1-6]|d?iii|d?ii|d?i)(?![a-z0-9])/i);
  if (!m) return null;
  const t = m[1].toLowerCase().replace(/^d(?=i)/, '');
  return { i: 'I', ii: 'II', iii: 'III', avr: 'aVR', avl: 'aVL', avf: 'aVF' }[t] || t.toUpperCase();
}
