/**
 * FOREX trade simulation and statistics for the technical analysis (the markets
 * page with / without AI and the bot's manual analysis are used for SPOT FX,
 * not binary options — owner, Dec 2026).
 *
 * A trade is judged the way a forex account books it:
 *   • entry at the NEXT bar's open (the signal bar is closed first), buying at
 *     the ask (bid + spread), selling at the bid; bars are bid prices;
 *   • stop-loss `sl`×ATR and take-profit `tp`×ATR from the fill price;
 *     a long exits on the bid, a short on the ask (bid + spread), so the spread
 *     is paid exactly once, as on a real account;
 *   • stop and target touched inside the same bar → counted as the STOP
 *     (conservative: the bar order is unknown); a gap through the stop fills at
 *     the open (worse than the stop);
 *   • neither touched within `maxBars` → closed at that bar's close;
 *   • the result is in R (multiples of the risk taken): −1 = full stop.
 * Spread = typical spread × the same retail multipliers the bot uses
 * (HAYO_SPREAD_MULT in London/New York hours, HAYO_SPREAD_MULT_OFF_HOURS else).
 */
import type { EvBar } from "./evidence";
import { TYPICAL_SPREAD } from "./market-analysis";

export interface FxProfile { id: string; sl: number; tp: number; maxBars: number; label: string }
/** Stop / target pairs that are measured (each one is a separate calibration cell). */
export const FX_PROFILES: FxProfile[] = [
  { id: "1.5-2.5", sl: 1.5, tp: 2.5, maxBars: 48, label: "وقف 1.5 ATR / هدف 2.5 ATR" },
  { id: "1-1.5", sl: 1, tp: 1.5, maxBars: 48, label: "وقف 1 ATR / هدف 1.5 ATR" },
  { id: "1-2", sl: 1, tp: 2, maxBars: 48, label: "وقف 1 ATR / هدف 2 ATR" },
];
export const DEFAULT_FX_PROFILE = FX_PROFILES[0];
export const fxProfile = (id: string | undefined) => FX_PROFILES.find(p => p.id === id) ?? null;

const SPREAD_MULT = Number(process.env.HAYO_SPREAD_MULT ?? 1.25);
const SPREAD_MULT_OFF_HOURS = Number(process.env.HAYO_SPREAD_MULT_OFF_HOURS ?? 1.8);
/** Expected retail spread (price units) for a pair at time t; null if unknown. */
export function fxSpread(pair: string, t = Date.now()): number | null {
  const sp = TYPICAL_SPREAD[pair];
  if (!sp) return null;
  const h = new Date(t).getUTCHours();
  return sp * (h >= 7 && h < 21 ? SPREAD_MULT : SPREAD_MULT_OFF_HOURS);
}

export interface FxTrade { R: number; exit: number; how: "tp" | "sl" | "time" }

/** Simulate one trade signalled on CLOSED bar i (entry at bar i+1's open). null = not enough future bars. */
export function simFx(b: EvBar[], i: number, dir: 1 | -1, atr: number, p: FxProfile, spread: number): FxTrade | null {
  if (!(atr > 0) || i + 1 >= b.length) return null;
  const risk = p.sl * atr;
  const E = dir === 1 ? b[i + 1].open + spread : b[i + 1].open;
  const SL = E - dir * risk, TP = E + dir * p.tp * atr;
  const R = (exitPx: number) => (dir * (exitPx - E)) / risk;
  const last = i + p.maxBars;
  for (let j = i + 1; j <= last; j++) {
    if (j >= b.length) return null;
    // prices this side exits on: long → bid; short → ask (bid + spread)
    const o = dir === 1 ? b[j].open : b[j].open + spread;
    const hi = dir === 1 ? b[j].high : b[j].high + spread;
    const lo = dir === 1 ? b[j].low : b[j].low + spread;
    if (j > i + 1) {                                    // gap at the open (weekend / news)
      if (dir === 1 ? o <= SL : o >= SL) return { R: R(o), exit: j, how: "sl" };
      if (dir === 1 ? o >= TP : o <= TP) return { R: R(TP), exit: j, how: "tp" };
    }
    const hitSL = dir === 1 ? lo <= SL : hi >= SL;
    const hitTP = dir === 1 ? hi >= TP : lo <= TP;
    if (hitSL) return { R: R(SL), exit: j, how: "sl" };
    if (hitTP) return { R: R(TP), exit: j, how: "tp" };
    if (j === last) return { R: R(dir === 1 ? b[j].close : b[j].close + spread), exit: j, how: "time" };
  }
  return null;
}

// ─── statistics on R-multiples ────────────────────────────────────────
export interface RStats { n: number; win: number; wr: number; mean: number; sd: number; lo: number; pf: number; maxDD: number; total: number }
/** z for a two-sided level 1−alpha (Acklam; enough precision for confidence bounds). */
export function zOf(alpha: number): number {
  const p = 1 - alpha / 2;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const bb = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (p > 1 - 0.02425) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((bb[0] * r + bb[1]) * r + bb[2]) * r + bb[3]) * r + bb[4]) * r + 1);
}
/** R statistics; `rs` in chronological order (for the drawdown). `lo` = lower bound of the mean at 1−alpha. */
export function rStats(rs: number[], alpha = 0.05): RStats {
  const n = rs.length;
  if (!n) return { n: 0, win: 0, wr: 0, mean: 0, sd: 0, lo: 0, pf: 0, maxDD: 0, total: 0 };
  let s = 0, gp = 0, gl = 0, win = 0, eq = 0, peak = 0, dd = 0;
  for (const r of rs) {
    s += r; if (r > 0) { gp += r; win++; } else gl -= r;
    eq += r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
  }
  const mean = s / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, win, wr: win / n, mean, sd, lo: mean - zOf(alpha) * sd / Math.sqrt(n), pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0, maxDD: dd, total: s };
}
/**
 * Random-direction control: for the same entries, how often does picking long
 * or short at random give a mean R at least as good? `pairsLS` = [R if long, R if short].
 */
export function randomDirP(pairsLS: [number, number][], mean: number, draws = 1000): number | null {
  if (pairsLS.length < 20) return null;
  let ge = 0;
  for (let k = 0; k < draws; k++) {
    let s = 0;
    for (const [l, sh] of pairsLS) s += Math.random() < 0.5 ? l : sh;
    if (s / pairsLS.length >= mean) ge++;
  }
  return ge / draws;
}
const sgn = (v: number) => (v >= 0 ? "+" : "");
export const fmtR = (v: number, d = 2) => `${sgn(v)}${v.toFixed(d)}R`;
/** One-line Arabic summary of R stats. */
export function fmtRStats(s: RStats): string {
  if (!s.n) return "لا صفقات";
  return `متوسط ${fmtR(s.mean)} لكل صفقة (الحد الأدنى 95%: ${fmtR(s.lo)}) | فوز ${(s.wr * 100).toFixed(0)}% | معامل ربح ${isFinite(s.pf) ? s.pf.toFixed(2) : "∞"} | أقصى تراجع ${s.maxDD.toFixed(1)}R | n=${s.n}`;
}
