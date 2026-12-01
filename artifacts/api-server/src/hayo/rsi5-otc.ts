/**
 * Causal server-side port of "AHMAD.PROOOO 5RSI OTC" (AHMAD HAYO FUSION v6.8).
 *
 * Five RSIs, each with a band = triangular-weighted RSI midline ± k·stdev(RSI).
 * A signal is an RSI "deep penetration" of a band (crosses it by ≥ 3 RSI points)
 * on any of the five (OR mode = the indicator's default), read as a reversal:
 * below the lower band → BUY, above the upper band → SELL. Then the indicator's
 * smart filters: trend gate (no trade against a strong EMA slope confirmed by
 * the higher timeframe), S/R guard (no buy just under resistance / sell just
 * over support / after a strong level break), and the same-direction cooldown.
 *
 * The MQL4 midline is CENTERED (it averages up to HalfLength future RSI values),
 * so arrows drawn on history repaint and its on-chart stats look better than
 * live. This port uses only what the indicator sees on the live bar: the
 * one-sided weights (current + past values). Input: OLDEST-FIRST closed bars.
 */
export interface Rsi5Bar { open: number; high: number; low: number; close: number; time?: number }
export interface Rsi5Event { index: number; dir: "BUY" | "SELL"; votes: number; engines: number[] }

interface RsiCfg { len: number; half: number; dev: number; k: number }
// Defaults of the uploaded .mq4 (RSI 1..5)
export const RSI5_ENGINES: RsiCfg[] = [
  { len: 12, half: 5, dev: 100, k: 0.5 },
  { len: 5, half: 5, dev: 80, k: 0.8 },
  { len: 3, half: 6, dev: 200, k: 1.3 },
  { len: 4, half: 5, dev: 100, k: 1.0 },
  { len: 9, half: 5, dev: 150, k: 0.8 },
];
const PENETRATION = 3.0;          // SignalMode 3 "Deep Penetration"
const COOLDOWN = 5;               // SEQ_COOLDOWN, SameDirCooldown
const TREND_EMA = 21, TREND_SLOPE_BARS = 3, STRONG_SLOPE_ATR = 0.35, HTF_EMA = 21;
const SR_LOOKBACK = 80, SR_PIVOT = 2, SR_ZONE_ATR = 0.5, SR_BREAK_ATR = 0.3;
// first bar every band is defined on: longest stdev window + midline + RSI warm-up
const WARMUP = Math.max(...RSI5_ENGINES.map(e => e.dev + e.half + e.len)) + 1;
/** Higher timeframe that confirms the trend gate (the indicator uses M5 on M1). */
export const RSI5_HTF: Record<string, string | null> = { "1m": "5m", "5m": "15m", "15m": "1h", "30m": "4h", "1h": "4h", "4h": "1d", "1d": null };

export interface Rsi5Options {
  centered?: boolean;             // reproduce the repainting midline (research only)
  trendGate?: boolean;            // TG_BLOCK_STRONG (default on)
  srGuard?: boolean;              // SR_GUARD (default on)
  minVotes?: number;              // 1 = OR mode (default); 5 = RequireBothSignals
}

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
function bands(rs: number[], cfg: RsiCfg, centered: boolean): { up: number[]; dn: number[] } {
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
function atrSeries(b: Rsi5Bar[], p = 14): number[] {
  const tr = b.map((x, i) => i ? Math.max(x.high - x.low, Math.abs(x.high - b[i - 1].close), Math.abs(x.low - b[i - 1].close)) : x.high - x.low);
  const out = new Array<number>(b.length).fill(0); let s = 0;
  for (let i = 0; i < b.length; i++) { s += tr[i]; if (i >= p) s -= tr[i - p]; out[i] = i >= p - 1 ? s / p : 0; }
  return out;
}

/** S/R guard: pivots (strength 2) in the 80 bars before `i`; false = blocked. */
function srAllows(b: Rsi5Bar[], i: number, atr: number, buy: boolean): boolean {
  if (!(atr > 0)) return true;
  const zone = SR_ZONE_ATR * atr, brk = SR_BREAK_ATR * atr, P = SR_PIVOT;
  let atS = false, atR = false, brokeDown = false, brokeUp = false, any = false;
  for (let p = i - P - 1; p >= Math.max(P, i - SR_LOOKBACK); p--) {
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
  if (!any) return true;
  return buy ? !brokeDown && !(atR && !atS) : !brokeUp && !(atS && !atR);
}

/**
 * Every signal over the series. `htf` (optional, oldest-first, with `time`)
 * confirms the trend gate like the indicator's HTF = M5; without it the gate
 * uses the chart slope alone.
 */
export function detectRsi5Signals(bars: Rsi5Bar[], htf: Rsi5Bar[] | null = null, opt: Rsi5Options = {}): Rsi5Event[] {
  const n = bars.length; if (n < WARMUP + 2) return [];
  const centered = !!opt.centered, minVotes = opt.minVotes ?? 1;
  const trendGate = opt.trendGate ?? true, srGuard = opt.srGuard ?? true;
  const closes = bars.map(b => b.close);
  const eng = RSI5_ENGINES.map(cfg => { const rs = rsiSeries(closes, cfg.len); return { rs, ...bands(rs, cfg, centered) }; });
  const ema = emaSeries(closes, TREND_EMA), atr = atrSeries(bars);
  let hEma: number[] = [], hAtr: number[] = [], hTimes: number[] = [];
  if (htf && htf.length > 30) { hEma = emaSeries(htf.map(b => b.close), HTF_EMA); hAtr = atrSeries(htf); hTimes = htf.map(b => b.time ?? 0); }
  const htfDir = (t: number): number => {
    if (!hTimes.length) return 0;
    let lo = 0, hi = hTimes.length - 1, k = -1;            // HTF bar containing t
    while (lo <= hi) { const m = (lo + hi) >> 1; if (hTimes[m] <= t) { k = m; lo = m + 1; } else hi = m - 1; }
    const c = k - 1;                                         // last CLOSED htf bar
    if (c < 2 || !(hAtr[c] > 0)) return 0;
    const s = (hEma[c] - hEma[c - 2]) / hAtr[c];
    return s > 0.05 ? 1 : s < -0.05 ? -1 : 0;
  };
  const out: Rsi5Event[] = [];
  let lastBuy = -1e9, lastSell = -1e9;
  for (let i = WARMUP; i < n; i++) {
    const bv: number[] = [], sv: number[] = [];
    eng.forEach((e, k) => {
      const r = e.rs[i], p = e.rs[i - 1];
      if (!(r > 0 && p > 0) || !isFinite(e.dn[i])) return;
      if (p > e.dn[i] && r < e.dn[i] - PENETRATION) bv.push(k + 1);
      if (p < e.up[i] && r > e.up[i] + PENETRATION) sv.push(k + 1);
    });
    for (const [dir, votes] of [["BUY", bv], ["SELL", sv]] as const) {
      if (votes.length < minVotes) continue;
      const buy = dir === "BUY";
      if (i - (buy ? lastBuy : lastSell) <= COOLDOWN) continue;
      if (trendGate && atr[i] > 0) {
        const s = (ema[i] - ema[i - TREND_SLOPE_BARS]) / atr[i];
        const h = htfDir(bars[i].time ?? 0);
        if (buy && s <= -STRONG_SLOPE_ATR && (!hTimes.length || h <= 0)) continue;
        if (!buy && s >= STRONG_SLOPE_ATR && (!hTimes.length || h >= 0)) continue;
      }
      if (srGuard && !srAllows(bars, i, atr[i], buy)) continue;
      out.push({ index: i, dir, votes: votes.length, engines: [...votes] });
      if (buy) lastBuy = i; else lastSell = i;
    }
  }
  return out;
}

/** Signal on the NEWEST closed bar, or null. */
export function lastBarRsi5Signal(bars: Rsi5Bar[], htf: Rsi5Bar[] | null = null, opt: Rsi5Options = {}): Rsi5Event | null {
  const ev = detectRsi5Signals(bars, htf, opt);
  const last = ev[ev.length - 1];
  return last && last.index === bars.length - 1 ? last : null;
}
