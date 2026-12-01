/**
 * HAYO ULTIMATE FUSION — causal server-side port of the owner's MT4 indicator
 * (5 × RSI with bands + smart M1 trend and S/R filters).
 *
 * Five RSIs, each with a band = triangular-weighted RSI midline ± k·stdev(RSI).
 * A band cross (first touch / penetration / deep penetration) on any of the five
 * (or on all five) is read as a reversal: through the lower band → BUY, through
 * the upper band → SELL. Then the indicator's filters: trend gate (EMA slope in
 * ATR units, optionally confirmed by the higher timeframe), S/R guard (pivot
 * levels; no buy just under resistance / sell just over support / after a
 * strong level break) and the signal sequence (alternate / none / cooldown).
 * Every input of the indicator's control panel is a field of FusionSettings.
 *
 * The MQL4 midline is CENTERED (it averages up to HalfLength future RSI values),
 * so arrows drawn on history repaint. This port uses only what the indicator
 * sees on the live bar: the one-sided weights. Input: OLDEST-FIRST bars.
 */
export interface FusionBar { open: number; high: number; low: number; close: number; time?: number }
export interface FusionEvent { index: number; dir: "BUY" | "SELL"; votes: number; engines: number[] }
export interface FusionRsi { len: number; half: number; dev: number; k: number }
export interface FusionSettings {
  rsi: FusionRsi[];                 // RSI 1..5: RsiLength, HalfLength, DevPeriod, Deviations
  signalMode: 1 | 2 | 3;            // 1 first touch, 2 penetration, 3 deep penetration
  depth: number;                    // PenetrationDepth (RSI points, mode 3)
  requireAll: boolean;              // RequireBothSignals: all five on the same candle
  seqMode: 0 | 1 | 2;               // 0 alternate, 1 none, 2 cooldown
  cooldown: number;                 // SameDirCooldown (bars)
  trendGate: 0 | 1 | 2;             // 0 off, 1 block against a strong trend, 2 with the trend only
  trendEma: number;                 // TrendEMA
  slopeBars: number;                // TrendSlopeBars
  strongSlope: number;              // StrongSlopeATR
  useHtf: boolean;                  // UseHTFConfirm
  htfEma: number;                   // HTFEMA
  srGate: 0 | 1 | 2;                // 0 off, 1 guard, 2 strict
  srLookback: number;               // SRLookback
  srPivot: number;                  // SRPivotStrength
  srZone: number;                   // SRZoneATR
  srBreak: number;                  // SRBreakATR
}

/** The indicator's own defaults. */
export const DEFAULT_FUSION: FusionSettings = {
  rsi: [
    { len: 12, half: 5, dev: 100, k: 0.5 },
    { len: 5, half: 5, dev: 80, k: 0.8 },
    { len: 3, half: 6, dev: 200, k: 1.3 },
    { len: 4, half: 5, dev: 100, k: 1.0 },
    { len: 9, half: 5, dev: 150, k: 0.8 },
  ],
  signalMode: 3, depth: 3.0, requireAll: false, seqMode: 2, cooldown: 5,
  trendGate: 1, trendEma: 21, slopeBars: 3, strongSlope: 0.35, useHtf: true, htfEma: 21,
  srGate: 1, srLookback: 80, srPivot: 2, srZone: 0.5, srBreak: 0.3,
};

/** Allowed range of every numeric field (the bot validates typed values with it). */
export const FUSION_LIMITS: Record<string, [number, number, boolean]> = {
  // [min, max, integer]
  len: [2, 50, true], half: [1, 20, true], dev: [10, 250, true], k: [0.1, 5, false],
  depth: [0, 20, false], cooldown: [0, 50, true],
  trendEma: [2, 200, true], slopeBars: [1, 20, true], strongSlope: [0.05, 5, false], htfEma: [2, 200, true],
  srLookback: [10, 250, true], srPivot: [1, 10, true], srZone: [0.05, 5, false], srBreak: [0.05, 5, false],
};

/** Merge saved settings over the defaults (missing / invalid fields fall back). */
export function normalizeFusion(raw: any): FusionSettings {
  const d = DEFAULT_FUSION, out: any = { ...d, ...(raw && typeof raw === "object" ? raw : {}) };
  const num = (v: any, key: string, def: number) => {
    const [lo, hi, int] = FUSION_LIMITS[key]; const x = Number(v);
    return isFinite(x) && x >= lo && x <= hi ? (int ? Math.round(x) : x) : def;
  };
  out.rsi = d.rsi.map((def, i) => {
    const r = Array.isArray(raw?.rsi) ? raw.rsi[i] ?? {} : {};
    return { len: num(r.len, "len", def.len), half: num(r.half, "half", def.half), dev: num(r.dev, "dev", def.dev), k: num(r.k, "k", def.k) };
  });
  for (const key of ["depth", "cooldown", "trendEma", "slopeBars", "strongSlope", "htfEma", "srLookback", "srPivot", "srZone", "srBreak"] as const)
    out[key] = num(out[key], key, d[key]);
  out.signalMode = [1, 2, 3].includes(out.signalMode) ? out.signalMode : d.signalMode;
  out.seqMode = [0, 1, 2].includes(out.seqMode) ? out.seqMode : d.seqMode;
  out.trendGate = [0, 1, 2].includes(out.trendGate) ? out.trendGate : d.trendGate;
  out.srGate = [0, 1, 2].includes(out.srGate) ? out.srGate : d.srGate;
  out.requireAll = !!out.requireAll; out.useHtf = !!out.useHtf;
  return out as FusionSettings;
}

/** First bar every band is defined on (longest stdev window + midline + RSI warm-up). */
export function fusionWarmup(s: FusionSettings): number {
  return Math.max(...s.rsi.map(e => e.dev + e.half + e.len), s.srLookback + s.srPivot + 1, s.trendEma + s.slopeBars) + 1;
}

/** Higher timeframe that confirms the trend gate (the indicator uses M5 on M1). */
export const FUSION_HTF: Record<string, string | null> = { "1m": "5m", "5m": "15m", "15m": "1h", "30m": "4h", "1h": "4h", "4h": "1d", "1d": null };

/** MT4 iRSI (Wilder smoothing), oldest-first. 0 until warmed up. */
function rsiSeries(c: number[], len: number): number[] {
  const out = new Array<number>(c.length).fill(0);
  if (c.length <= len) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= len; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= len; l /= len;
  out[len] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = len + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (len - 1) + (d > 0 ? d : 0)) / len;
    l = (l * (len - 1) + (d < 0 ? -d : 0)) / len;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** Band at every bar: one-sided triangular midline ± k·stdev(RSI over `dev` bars). */
function bands(rs: number[], cfg: FusionRsi, centered: boolean): { up: number[]; dn: number[] } {
  const n = rs.length, up = new Array<number>(n).fill(NaN), dn = new Array<number>(n).fill(NaN);
  for (let i = cfg.dev + cfg.half; i < n; i++) {
    let sum = (cfg.half + 1) * rs[i], sw = cfg.half + 1;
    for (let j = 1, k = cfg.half; j <= cfg.half; j++, k--) {
      sum += k * rs[i - j]; sw += k;
      if (centered && i + j < n) { sum += k * rs[i + j]; sw += k; }
    }
    const mid = sum / sw;
    let m = 0; for (let j = 0; j < cfg.dev; j++) m += rs[i - j]; m /= cfg.dev;
    let v = 0; for (let j = 0; j < cfg.dev; j++) { const d = rs[i - j] - m; v += d * d; }
    const sd = Math.sqrt(v / cfg.dev);
    up[i] = mid + sd * cfg.k; dn[i] = mid - sd * cfg.k;
  }
  return { up, dn };
}

function emaSeries(v: number[], p: number): number[] {
  const out = new Array<number>(v.length); const a = 2 / (p + 1);
  for (let i = 0; i < v.length; i++) out[i] = i ? v[i] * a + out[i - 1] * (1 - a) : v[i];
  return out;
}
/** MT4 iATR: simple average of the last 14 true ranges. */
function atrSeries(b: FusionBar[], p = 14): number[] {
  const tr = b.map((x, i) => i ? Math.max(x.high - x.low, Math.abs(x.high - b[i - 1].close), Math.abs(x.low - b[i - 1].close)) : x.high - x.low);
  const out = new Array<number>(b.length).fill(0); let s = 0;
  for (let i = 0; i < b.length; i++) { s += tr[i]; if (i >= p) s -= tr[i - p]; out[i] = i >= p - 1 ? s / p : 0; }
  return out;
}

/** S/R filter: pivot levels in the lookback before `i`; false = blocked. */
function srAllows(b: FusionBar[], i: number, atr: number, buy: boolean, s: FusionSettings): boolean {
  if (s.srGate === 0 || !(atr > 0)) return true;
  const zone = s.srZone * atr, brk = s.srBreak * atr, P = s.srPivot;
  let atS = false, atR = false, brokeDown = false, brokeUp = false, any = false;
  for (let p = i - P - 1; p >= Math.max(P, i - s.srLookback); p--) {
    let isH = true, isL = true;
    for (let k = 1; k <= P; k++) {
      if (b[p].high <= b[p + k].high || b[p].high < b[p - k].high) isH = false;
      if (b[p].low >= b[p + k].low || b[p].low > b[p - k].low) isL = false;
    }
    const lv: number[] = [];
    if (isH) lv.push(b[p].high);
    if (isL) lv.push(b[p].low);
    for (const L of lv) {
      any = true;
      const dLow = b[i].low - L, dHigh = L - b[i].high;
      if (dLow >= -zone * 0.5 && dLow <= zone) atS = true;
      if (dHigh >= -zone * 0.5 && dHigh <= zone) atR = true;
      if (b[i].open > L && b[i].close < L - brk) brokeDown = true;
      if (b[i].open < L && b[i].close > L + brk) brokeUp = true;
    }
  }
  if (!any) return s.srGate !== 2;
  if (buy) {
    if (brokeDown || (atR && !atS)) return false;
    return s.srGate === 2 ? atS : true;
  }
  if (brokeUp || (atS && !atR)) return false;
  return s.srGate === 2 ? atR : true;
}

function crossed(rsi: number, prev: number, level: number, upper: boolean, s: FusionSettings): boolean {
  if (s.signalMode === 1) return upper ? prev < level && rsi >= level : prev > level && rsi <= level;
  if (s.signalMode === 2) return upper ? prev < level && rsi > level : prev > level && rsi < level;
  return upper ? prev < level && rsi > level + s.depth : prev > level && rsi < level - s.depth;
}

/**
 * Every signal over the series. `htf` (optional, oldest-first, with `time`)
 * confirms the trend gate like the indicator's HTF; without it the gate uses
 * the chart slope alone.
 */
export function detectFusionSignals(bars: FusionBar[], htf: FusionBar[] | null = null,
  settings: FusionSettings = DEFAULT_FUSION, centered = false,
  latched: ReadonlyMap<number, 1 | -1> | null = null): FusionEvent[] {
  const s = settings, warm = fusionWarmup(s), n = bars.length;
  if (n < warm + 2) return [];
  const closes = bars.map(b => b.close);
  const eng = s.rsi.map(cfg => { const rs = rsiSeries(closes, cfg.len); return { rs, ...bands(rs, cfg, centered) }; });
  const ema = emaSeries(closes, s.trendEma), atr = atrSeries(bars);
  let hEma: number[] = [], hAtr: number[] = [], hTimes: number[] = [];
  if (s.useHtf && htf && htf.length > s.htfEma + 5) { hEma = emaSeries(htf.map(b => b.close), s.htfEma); hAtr = atrSeries(htf); hTimes = htf.map(b => b.time ?? 0); }
  const htfDir = (t: number): number => {
    if (!hTimes.length) return 0;
    let lo = 0, hi = hTimes.length - 1, k = -1;            // HTF bar containing t
    while (lo <= hi) { const m = (lo + hi) >> 1; if (hTimes[m] <= t) { k = m; lo = m + 1; } else hi = m - 1; }
    const c = k - 1;                                         // last CLOSED htf bar
    if (c < 2 || !(hAtr[c] > 0)) return 0;
    const sl = (hEma[c] - hEma[c - 2]) / hAtr[c];
    return sl > 0.05 ? 1 : sl < -0.05 ? -1 : 0;
  };
  const trendOk = (i: number, buy: boolean): boolean => {
    if (s.trendGate === 0 || !(atr[i] > 0)) return true;
    const sl = (ema[i] - ema[i - s.slopeBars]) / atr[i];
    const useH = s.useHtf && hTimes.length > 0, h = useH ? htfDir(bars[i].time ?? 0) : 0;
    if (s.trendGate === 1) {
      if (buy && sl <= -s.strongSlope && (!useH || h <= 0)) return false;
      if (!buy && sl >= s.strongSlope && (!useH || h >= 0)) return false;
      return true;
    }
    const dir = useH ? h : sl > 0.05 ? 1 : sl < -0.05 ? -1 : 0;
    return buy ? dir >= 0 : dir <= 0;
  };
  const out: FusionEvent[] = [];
  let lastBuy = -1e9, lastSell = -1e9, lastDir = 0, lastAt = -1e9;
  const need = s.requireAll ? s.rsi.length : 1;
  for (let i = warm; i < n; i++) {
    // A dot the indicator already latched on this bar while it was forming
    // (StoreSignal): it stays, counts for the sequence/cooldown, and the bar
    // gets no other dot.
    const held = latched?.get(bars[i].time ?? -1);
    if (held) {
      if (held === 1) lastBuy = i; else lastSell = i;
      lastDir = held; lastAt = i;
      continue;
    }
    const bv: number[] = [], sv: number[] = [];
    eng.forEach((e, k) => {
      const r = e.rs[i], p = e.rs[i - 1];
      if (!(r > 0 && p > 0) || !isFinite(e.dn[i])) return;
      if (crossed(r, p, e.dn[i], false, s)) bv.push(k + 1);
      if (crossed(r, p, e.up[i], true, s)) sv.push(k + 1);
    });
    for (const [dir, votes] of [["BUY", bv], ["SELL", sv]] as const) {
      if (votes.length < need) continue;
      const buy = dir === "BUY", d = buy ? 1 : -1;
      if (s.seqMode === 0 && i - lastAt <= 100 && lastDir === d) continue;         // alternate
      if (s.seqMode === 2 && i - (buy ? lastBuy : lastSell) <= Math.max(1, s.cooldown)) continue;
      if (!trendOk(i, buy) || !srAllows(bars, i, atr[i], buy, s)) continue;
      out.push({ index: i, dir, votes: votes.length, engines: [...votes] });
      if (buy) lastBuy = i; else lastSell = i;
      lastDir = d; lastAt = i;
    }
  }
  return out;
}

/** Signal on the NEWEST bar, or null. */
export function lastBarFusionSignal(bars: FusionBar[], htf: FusionBar[] | null = null,
  settings: FusionSettings = DEFAULT_FUSION, latched: ReadonlyMap<number, 1 | -1> | null = null): FusionEvent | null {
  const ev = detectFusionSignals(bars, htf, settings, false, latched);
  const last = ev[ev.length - 1];
  return last && last.index === bars.length - 1 ? last : null;
}
