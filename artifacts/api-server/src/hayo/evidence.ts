/**
 * Evidence features — a SMALL set of decorrelated, continuous measures for the
 * short-horizon direction of FX / gold, replacing "16 strategies vote" as the
 * input of a calibrated model (council review, Dec 2026):
 *
 *   stretch   (close − EMA20) / ATR           — short-term mean-reversion pressure
 *   ret1      1-bar return / ATR              — last-bar impulse (micro reversal / follow-through)
 *   ret3      3-bar return / ATR
 *   erSigned  efficiency ratio(20) × direction — trend quality, not just trend
 *   adxDir    ADX/50 × sign(+DI − −DI)
 *   rsi2      (RSI(2) − 50) / 50              — short-term exhaustion
 *   clv       close location in the last bar's range (−1 … +1)
 *   htf       higher-timeframe trend (+1 / −1 / 0), same rule as the live bot
 *   dayPos    position in the prior trading day's range (−0.5 … +0.5, clipped ±1.5)
 *   sweep     +1 prior-day/20-bar low swept and reclaimed in the last 3 bars, −1 high
 *   stretch×ER, stretch×ATR-percentile — interactions: reversion works in ranges
 *
 * Every series is CAUSAL: value i uses bars ≤ i only (no fractals, no centring),
 * so a vectorised pass over history equals what the live bot sees bar by bar.
 * Features are oriented "up" (positive → price more likely higher).
 */
export interface EvBar { t: number; open: number; high: number; low: number; close: number }

export const EVIDENCE_NAMES = [
  "stretch", "ret1", "ret3", "erSigned", "adxDir", "rsi2", "clv", "htf", "dayPos", "sweep", "stretchXer", "stretchXvol",
] as const;
export type EvidenceName = typeof EVIDENCE_NAMES[number];

const clip = (x: number, a: number) => (x > a ? a : x < -a ? -a : x);

function emaSeries(x: number[], n: number): number[] {
  const k = 2 / (n + 1), out = new Array(x.length).fill(NaN);
  let e = NaN;
  for (let i = 0; i < x.length; i++) { e = isNaN(e) ? x[i] : x[i] * k + e * (1 - k); out[i] = e; }
  return out;
}
/** Wilder ATR series. */
function atrSeries(b: EvBar[], n = 14): number[] {
  const out = new Array(b.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].high - b[i].low, Math.abs(b[i].high - b[i - 1].close), Math.abs(b[i].low - b[i - 1].close));
    a = isNaN(a) ? tr : (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}
function rsiSeries(c: number[], n: number): number[] {
  const out = new Array(c.length).fill(NaN);
  let g = 0, l = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= n) { g += up / n; l += dn / n; if (i === n) out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); continue; }
    g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
function adxSeries(b: EvBar[], n = 14): { adx: number[]; dir: number[] } {
  const adx = new Array(b.length).fill(NaN), dir = new Array(b.length).fill(0);
  let tr = 0, pdm = 0, mdm = 0, dxAvg = NaN, cnt = 0;
  for (let i = 1; i < b.length; i++) {
    const up = b[i].high - b[i - 1].high, dn = b[i - 1].low - b[i].low;
    const p = up > dn && up > 0 ? up : 0, m = dn > up && dn > 0 ? dn : 0;
    const t = Math.max(b[i].high - b[i].low, Math.abs(b[i].high - b[i - 1].close), Math.abs(b[i].low - b[i - 1].close));
    tr = tr - tr / n + t; pdm = pdm - pdm / n + p; mdm = mdm - mdm / n + m;
    if (++cnt < n || tr <= 0) continue;
    const pdi = 100 * pdm / tr, mdi = 100 * mdm / tr, s = pdi + mdi;
    const dx = s > 0 ? 100 * Math.abs(pdi - mdi) / s : 0;
    dxAvg = isNaN(dxAvg) ? dx : (dxAvg * (n - 1) + dx) / n;
    adx[i] = dxAvg; dir[i] = pdi > mdi ? 1 : pdi < mdi ? -1 : 0;
  }
  return { adx, dir };
}
/** FX trading day: rolls at 17:00 New York ≈ 22:00 UTC (21:00 in US summer time — ±1h). */
const fxDay = (t: number) => Math.floor((t + 2 * 3_600_000) / 86_400_000);

/**
 * Higher-timeframe direction at each low-TF bar, from HTF bars CLOSED by then —
 * the live rule (computeHtfBias): price > SMA20 ≥ SMA50 → +1, price < SMA20 ≤ SMA50 → −1.
 */
export function htfDirSeries(low: EvBar[], lowMs: number, htf: EvBar[], htfMs: number): number[] {
  const out = new Array(low.length).fill(0);
  let k = -1;
  const closes = htf.map(b => b.close);
  for (let i = 0; i < low.length; i++) {
    const closeT = low[i].t + lowMs;
    while (k + 1 < htf.length && htf[k + 1].t + htfMs <= closeT) k++;
    if (k < 50) continue;
    const w = closes.slice(Math.max(0, k - 59), k + 1);
    const sma = (n: number) => w.slice(-n).reduce((a, b) => a + b, 0) / n;
    const p = w[w.length - 1], s20 = sma(20), s50 = sma(50);
    out[i] = p > s20 && s20 >= s50 ? 1 : p < s20 && s20 <= s50 ? -1 : 0;
  }
  return out;
}

/** Feature matrix (rows = bars; NaN-free from `warm` on). `htf` = htfDirSeries(...) or zeros. */
export function evidenceSeries(b: EvBar[], htf: number[]): { X: Float64Array[]; warm: number } {
  const n = b.length, c = b.map(x => x.close);
  const ema20 = emaSeries(c, 20), atr = atrSeries(b), rsi2 = rsiSeries(c, 2), { adx, dir } = adxSeries(b);
  // ATR percentile over the last 500 bars (sorted window would be O(n·w); sample every 5th bar)
  const atrPct = new Array(n).fill(0.5);
  for (let i = 0; i < n; i++) {
    if (!(atr[i] > 0)) continue;
    let below = 0, tot = 0;
    for (let j = Math.max(14, i - 500); j < i; j += 5) if (atr[j] > 0) { tot++; if (atr[j] < atr[i]) below++; }
    atrPct[i] = tot ? below / tot : 0.5;
  }
  // prior trading day high/low
  const pdh = new Array(n).fill(NaN), pdl = new Array(n).fill(NaN);
  let curDay = NaN, curH = -Infinity, curL = Infinity, prevH = NaN, prevL = NaN;
  for (let i = 0; i < n; i++) {
    const d = fxDay(b[i].t);
    if (d !== curDay) { if (!isNaN(curDay)) { prevH = curH; prevL = curL; } curDay = d; curH = -Infinity; curL = Infinity; }
    pdh[i] = prevH; pdl[i] = prevL;
    curH = Math.max(curH, b[i].high); curL = Math.min(curL, b[i].low);
  }
  const warm = 60;
  const X: Float64Array[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const x = new Float64Array(EVIDENCE_NAMES.length).fill(NaN);
    X[i] = x;
    const a = atr[i];
    if (i < warm || !(a > 0) || isNaN(adx[i])) continue;
    const stretch = clip((c[i] - ema20[i]) / a, 6);
    let path = 0;
    for (let j = i - 19; j <= i; j++) path += Math.abs(c[j] - c[j - 1]);
    const net = c[i] - c[i - 20], er = path > 0 ? Math.abs(net) / path : 0;
    const range = b[i].high - b[i].low;
    const clv = range > 0 ? ((c[i] - b[i].low) - (b[i].high - c[i])) / range : 0;
    let dayPos = 0;
    if (pdh[i] > pdl[i]) dayPos = clip((c[i] - pdl[i]) / (pdh[i] - pdl[i]) - 0.5, 1.5);
    // sweep & reclaim within the last 3 bars of the prior-day or prior-20-bar extreme
    let sweep = 0;
    for (let j = Math.max(21, i - 2); j <= i && sweep === 0; j++) {
      let lo20 = Infinity, hi20 = -Infinity;
      for (let q = j - 20; q < j; q++) { lo20 = Math.min(lo20, b[q].low); hi20 = Math.max(hi20, b[q].high); }
      const lo = isNaN(pdl[j]) ? lo20 : Math.min(lo20, pdl[j]), hi = isNaN(pdh[j]) ? hi20 : Math.max(hi20, pdh[j]);
      if (b[j].low < lo && c[i] > lo) sweep = 1;
      else if (b[j].high > hi && c[i] < hi) sweep = -1;
    }
    x[0] = stretch;
    x[1] = clip((c[i] - c[i - 1]) / a, 6);
    x[2] = clip((c[i] - c[i - 3]) / a, 8);
    x[3] = er * Math.sign(net);
    x[4] = (adx[i] / 50) * dir[i];
    x[5] = (rsi2[i] - 50) / 50;
    x[6] = clv;
    x[7] = htf[i] ?? 0;
    x[8] = dayPos;
    x[9] = sweep;
    x[10] = stretch * er;
    x[11] = stretch * atrPct[i];
  }
  return { X, warm };
}

// ─── L2-regularised logistic regression (standardised features) ───────
export interface LogitModel { names: string[]; mu: number[]; sd: number[]; w: number[]; b: number }

export function fitLogit(X: Float64Array[], y: number[], l2 = 1.0, iters = 400, lr = 0.2): LogitModel {
  const m = X[0].length, n = X.length;
  const mu = new Array(m).fill(0), sd = new Array(m).fill(0);
  for (const x of X) for (let j = 0; j < m; j++) mu[j] += x[j] / n;
  for (const x of X) for (let j = 0; j < m; j++) sd[j] += (x[j] - mu[j]) ** 2 / n;
  for (let j = 0; j < m; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const Z = X.map(x => Array.from(x, (v, j) => (v - mu[j]) / sd[j]));
  const w = new Array(m).fill(0);
  let b = 0;
  for (let it = 0; it < iters; it++) {
    const gw = new Array(m).fill(0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      let z = b;
      for (let j = 0; j < m; j++) z += w[j] * Z[i][j];
      const e = 1 / (1 + Math.exp(-z)) - y[i];
      gb += e;
      for (let j = 0; j < m; j++) gw[j] += e * Z[i][j];
    }
    b -= lr * gb / n;
    for (let j = 0; j < m; j++) w[j] -= lr * (gw[j] / n + (l2 / n) * w[j]);
  }
  return { names: [...EVIDENCE_NAMES], mu, sd, w, b };
}

export function predictLogit(mdl: LogitModel, x: ArrayLike<number>): number {
  let z = mdl.b;
  for (let j = 0; j < mdl.w.length; j++) z += mdl.w[j] * (x[j] - mdl.mu[j]) / mdl.sd[j];
  return 1 / (1 + Math.exp(-z));
}
