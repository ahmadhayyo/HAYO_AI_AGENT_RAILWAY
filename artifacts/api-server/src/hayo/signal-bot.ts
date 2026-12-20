/**
 * Signal Bot (بوت الإشارات) — mobile binary-options signal page on LIVE pairs.
 *
 * Flow: pick a live pair + frame → 8 readings from the platform's own engines
 * (live ticks, closed candles, statistical S/R of market-reading.ts) → Claude
 * picks HIGHER / LOWER (always a direction, by the owner's choice) and, when
 * asked, the duration in candles (1–7) → entry = the live tick at that moment →
 * the trade is settled by the real tick at its exact expiry and journaled, so the
 * "Today" tab shows the bot's REAL win rate and longest loss streak.
 *
 * Seconds frames (5s/15s/30s) are built from the live tick stream (OANDA/Deriv);
 * minute frames from closed candles. Live markets only — no OTC.
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { fetchOhlcFallback, dropFormingCandle, isFxMarketOpen, fetchRealtimePrice } from "./market-data";
import { startLiveFeed, liveTick, recentTicks, tickAt } from "./live-feed";
import { OTC_PAIRS, quotexCandles, startQuotexFeed, quotexStatus, onOtcRegistered, otcAssetOpen, otcEnsure, otcPairsState } from "./quotex-feed";
import { computeMarketReading, type MarketReading } from "./market-reading";
import { callProvider, hasNativeKey, type AIProvider } from "./providers";

export const BOT_PAIRS: Record<string, string> = {
  EURUSD: "EUR/USD", GBPUSD: "GBP/USD", USDJPY: "USD/JPY", GBPJPY: "GBP/JPY", USDCHF: "USD/CHF",
  AUDUSD: "AUD/USD", NZDUSD: "NZD/USD", USDCAD: "USD/CAD", EURGBP: "EUR/GBP", EURJPY: "EUR/JPY",
  EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD", XAUUSD: "XAU/USD", XAGUSD: "XAG/USD",
  BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",                       // crypto: trades 24/7 (Binance live)
};
// Quotex OTC (broker-generated prices) — mirrored from the OTC registry, which grows at runtime with
// every *_otc instrument Quotex lists (exotics like USDCOP_otc have no live-market twin).
onOtcRegistered((pair, symbol) => { BOT_PAIRS[pair] = symbol; });
export const BOT_FRAMES: Record<string, number> = { "5s": 5, "10s": 10, "15s": 15, "30s": 30, "1m": 60, "2m": 120, "3m": 180, "5m": 300, "15m": 900 };
export type BotFrame = keyof typeof BOT_FRAMES;
// Keep the published SUPER rule at 5/8. 10s remains available to manual/scanner
// users but is excluded from this fixed basket to avoid silently changing its denominator.
export const SUPER_FRAMES: BotFrame[] = ["5s", "15s", "30s", "1m", "2m", "3m", "5m", "15m"];

const PAYOUT = Number(process.env.HAYO_BOT_PAYOUT ?? 0.85);
export const BREAKEVEN_WR = 1 / (1 + PAYOUT);

export interface BotReading { key: string; label: string; value: string; lean: -1 | 0 | 1 }
export interface BotTrade {
  id: number; pair: string; frame: string; frameSec: number; durationSec: number;
  direction: "HIGHER" | "LOWER"; confidence: number; entry: number; entryAt: number; expiryAt: number;
  exitPrice: number | null; status: "open" | "win" | "loss" | "tie" | "void"; approx: boolean;
  source: string; provider: string; reason: string; readings: BotReading[]; durationBy: "frame" | "ai";
}

interface Bar { t: number; o: number; h: number; l: number; c: number }

/** Crypto trades 24/7 — the bot and the scanner keep working on weekends with these. */
export const CRYPTO_PAIRS = new Set(["BTCUSD", "ETHUSD"]);
export const isOtc = (pair: string) => pair.endsWith("_OTC");
const otcLive = () => quotexStatus().status === "authorized";
// OTC: open only if Quotex does not flag the asset closed AND it ticks right now (per asset, not per feed)
export const pairOpen = (pair: string) => (isOtc(pair) ? otcLive() && otcAssetOpen(pair) : CRYPTO_PAIRS.has(pair) || isFxMarketOpen());
const basePair = (pair: string) => pair.replace(/_OTC$/, "");

const STD_BASES = new Set(["EURUSD", "GBPUSD", "USDJPY", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD"]);
/** Exotic OTC (USDCOP ~4000, USDIDR ~16000, USDBRL ~5.5 ...): precision from the live price magnitude. */
function dynDecimals(pair: string): number {
  const px = liveTick(BOT_PAIRS[pair] ?? "", 600_000)?.price ?? 0;
  return px >= 1000 ? 2 : px >= 100 ? 3 : px >= 10 ? 4 : 5;
}
function pipOf(pair: string): number {
  if (isOtc(pair) && !STD_BASES.has(basePair(pair))) return 10 ** -(dynDecimals(pair) - 1);
  pair = basePair(pair);
  if (pair === "BTCUSD") return 1;
  if (pair === "ETHUSD") return 0.1;
  if (pair === "XAUUSD") return 0.1;
  if (pair === "XAGUSD") return 0.01;
  return pair.endsWith("JPY") ? 0.01 : 0.0001;
}
export function decimalsOf(pair: string): number {
  if (isOtc(pair) && !STD_BASES.has(basePair(pair))) return dynDecimals(pair);
  pair = basePair(pair);
  return CRYPTO_PAIRS.has(pair) || pair === "XAUUSD" ? 2 : pair === "XAGUSD" ? 3 : pair.endsWith("JPY") ? 3 : 5;
}

// ── candles (closed only), small cache so repeated presses do not hammer the feeds ──
const barCache = new Map<string, { at: number; bars: Bar[] }>();
async function closedBars(symbol: string, interval: string, n: number): Promise<Bar[]> {
  const key = `${symbol}|${interval}|${n}`;
  const ttl = interval === "1min" ? 15_000 : 45_000;
  const hit = barCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.bars;
  if (symbol.endsWith(" OTC")) {                         // Quotex OTC: candles come from the broker itself
    const pair = Object.keys(OTC_PAIRS).find(k => OTC_PAIRS[k].symbol === symbol)!;
    const sec: Record<string, number> = { "1min": 60, "5min": 300, "15min": 900, "1h": 3600, "4h": 14400 };
    const q = await quotexCandles(pair, sec[interval] ?? 60, n);
    if (q.length) barCache.set(key, { at: Date.now(), bars: q });
    return q.length ? q : hit?.bars ?? [];
  }
  const r = await fetchOhlcFallback(symbol, interval, n);
  if (!r || !Array.isArray(r.values) || !r.values.length) return hit?.bars ?? [];
  const vals = dropFormingCandle(r.values, interval);
  const toMs = (s: string) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(" ", "T") + "Z");
  const bars = [...vals].reverse().map((v: any) => ({
    t: Math.floor(toMs(String(v.datetime)) / 1000), o: +v.open, h: +v.high, l: +v.low, c: +v.close,
  })).filter(b => isFinite(b.t) && isFinite(b.c) && b.h >= b.l);
  barCache.set(key, { at: Date.now(), bars });
  return bars;
}

function aggregate(bars: Bar[], sec: number, nowSec: number): Bar[] {
  const out: Bar[] = []; const cur = Math.floor(nowSec / sec);
  for (const b of bars) {
    const k = Math.floor(b.t / sec);
    if (k >= cur) break;
    const last = out[out.length - 1];
    if (last && Math.floor(last.t / sec) === k) { last.h = Math.max(last.h, b.h); last.l = Math.min(last.l, b.l); last.c = b.c; }
    else out.push({ t: k * sec, o: b.o, h: b.h, l: b.l, c: b.c });
  }
  return out;
}

/** Closed seconds-candles from the live tick stream (the forming bucket is excluded). */
function tickBars(symbol: string, sec: number, count: number): Bar[] {
  const now = Date.now(); const ms = sec * 1000;
  const ticks = recentTicks(symbol, now - (count + 1) * ms);
  const out: Bar[] = []; const cur = Math.floor(now / ms);
  for (const tk of ticks) {
    const k = Math.floor(tk.at / ms);
    if (k >= cur) break;
    const last = out[out.length - 1];
    if (last && last.t === k * sec) { last.h = Math.max(last.h, tk.bid); last.l = Math.min(last.l, tk.bid); last.c = tk.bid; }
    else {
      // empty buckets between ticks repeat the last price (no trade = no move)
      if (last) for (let g = last.t / sec + 1; g < k; g++) out.push({ t: g * sec, o: last.c, h: last.c, l: last.c, c: last.c });
      out.push({ t: k * sec, o: tk.bid, h: tk.bid, l: tk.bid, c: tk.bid });
    }
  }
  return out.slice(-count);
}

// ── indicators ──────────────────────────────────────────────────────────────
function emaLast(c: number[], n: number): number { let e = c[0]; const k = 2 / (n + 1); for (let i = 1; i < c.length; i++) e = c[i] * k + e * (1 - k); return e; }
function rsi(c: number[], n = 14): number {
  if (c.length < n + 1) return 50;
  let au = 0, ad = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; au += Math.max(d, 0); ad += Math.max(-d, 0); }
  au /= n; ad /= n;
  for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; au = (au * (n - 1) + Math.max(d, 0)) / n; ad = (ad * (n - 1) + Math.max(-d, 0)) / n; }
  return ad === 0 ? (au === 0 ? 50 : 100) : 100 - 100 / (1 + au / ad);
}
function macdHist(c: number[]): { h: number; prev: number } {
  if (c.length < 40) return { h: 0, prev: 0 };
  const line: number[] = []; let e12 = c[0], e26 = c[0];
  for (const x of c) { e12 = x * (2 / 13) + e12 * (11 / 13); e26 = x * (2 / 27) + e26 * (25 / 27); line.push(e12 - e26); }
  let s = line[0]; const sig: number[] = [];
  for (const x of line) { s = x * 0.2 + s * 0.8; sig.push(s); }
  const n = line.length;
  return { h: line[n - 1] - sig[n - 1], prev: line[n - 2] - sig[n - 2] };
}
function atr(b: Bar[], n = 14): number {
  if (b.length < n + 1) return 0;
  let s = 0;
  for (let i = b.length - n; i < b.length; i++) s += Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
  return s / n;
}

// ── Fusion engines (measured 2026-12 on Yahoo M1/M5, 23 pairs, train 60% / holdout 40%,
//    cross-checked on the owner's XM .hst M1). Short binary expiries MEAN-REVERT: every
//    "momentum confirmation" (fast-EMA crosses, trend power) lost as continuation (47-49%)
//    and won as reversal (51-53%). Polarities below are the TRAIN-chosen ones; the holdout
//    numbers are what the UI and the AI are told. None reaches 54.05% (85% payout) alone.
const emaSeries = (c: number[], n: number): number[] => { const out = new Array(c.length); const k = 2 / (n + 1); out[0] = c[0]; for (let i = 1; i < c.length; i++) out[i] = c[i] * k + out[i - 1] * (1 - k); return out; };
/** Wilder RSI series, identical to the research script (au/ad start at 0). */
function rsiLastW(c: number[], n: number): number {
  let au = 0, ad = 0;
  for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; au = (au * (n - 1) + Math.max(d, 0)) / n; ad = (ad * (n - 1) + Math.max(-d, 0)) / n; }
  return 100 - 100 / (1 + au / (ad === 0 ? 1e-12 : ad));
}
export interface FusionVote { key: string; label: string; vote: -1 | 0 | 1; detail: string; measured: string }
// frameSec tunes SENSITIVITY only: seconds frames (<60s) are unmeasured and noisier, so their
// extreme/push triggers are relaxed to react faster. 1m/5m (>=60s) keep the EXACT measured thresholds.
export function fusionEngines(b: Bar[], frameSec = 60): { votes: FusionVote[]; score: number } {
  const micro = frameSec < 60;
  const n = b.length; const votes: FusionVote[] = [];
  const last = b[n - 1];
  const flat = !last || last.h === last.l || n < 60;
  const c = b.map(x => x.c);
  // E1 fast EMA ribbon 3/5/8/13/21 becomes fully ordered on THIS candle -> fade it
  const E = [3, 5, 8, 13, 21].map(k => emaSeries(c, k));
  const ord = (i: number, up: boolean) => E.every((e, j) => j === 4 || (up ? e[i] > E[j + 1][i] : e[i] < E[j + 1][i]));
  let e1 = 0; if (!flat) { if (ord(n - 1, true) && !ord(n - 2, true)) e1 = 1; else if (ord(n - 1, false) && !ord(n - 2, false)) e1 = -1; }
  votes.push({ key: "f_ribbon", label: "اندماج المتوسطات 3/5/8/13/21", vote: (-e1) as -1 | 0 | 1,
    detail: e1 > 0 ? "اكتمل ترتيب صاعد الآن ← ارتداد هابط" : e1 < 0 ? "اكتمل ترتيب هابط الآن ← ارتداد صاعد" : "لا ترتيب جديد", measured: "ارتداد ≈51.4–52.4%" });
  // E1b >= 3 fast-EMA pair crosses on the same candle -> fade
  const pairs = [[0, 1], [0, 2], [1, 2], [1, 3], [2, 3], [2, 4], [3, 4]];
  let cu = 0, cd = 0;
  for (const [a, z] of pairs) { const d0 = E[a][n - 2] - E[z][n - 2], d1 = E[a][n - 1] - E[z][n - 1]; if (d0 <= 0 && d1 > 0) cu++; if (d0 >= 0 && d1 < 0) cd++; }
  const crossMin = micro ? 2 : 3;                                  // seconds frames: 2 simultaneous crosses already matter
  const e1b = flat ? 0 : cu >= crossMin ? 1 : cd >= crossMin ? -1 : 0;
  votes.push({ key: "f_cross", label: "تقاطعات متزامنة لمتوسطات سريعة", vote: (-e1b) as -1 | 0 | 1,
    detail: e1b ? `${e1b > 0 ? cu : cd} تقاطعات ${e1b > 0 ? "صاعدة" : "هابطة"} على نفس الشمعة ← ارتداد` : `تقاطعات: ${cu} صاعد / ${cd} هابط`, measured: "ارتداد ≈51.2–51.8%" });
  // E2 RSI 2/3/5/7 all extreme -> reversal (micro frames: slightly looser bands so they fire in fast moves)
  const r = [2, 3, 5, 7].map(k => rsiLastW(c, k));
  const lo = micro ? [10, 15, 25, 30] : [5, 10, 20, 25], hi = micro ? [90, 85, 75, 70] : [95, 90, 80, 75];
  const e2 = flat ? 0 : r[0] < lo[0] && r[1] < lo[1] && r[2] < lo[2] && r[3] < lo[3] ? 1 : r[0] > hi[0] && r[1] > hi[1] && r[2] > hi[2] && r[3] > hi[3] ? -1 : 0;
  votes.push({ key: "f_rsi", label: "اندماج RSI 2/3/5/7", vote: e2 as -1 | 0 | 1,
    detail: `${r.map(x => x.toFixed(0)).join(" / ")}${e2 > 0 ? " ← تشبع بيعي جماعي" : e2 < 0 ? " ← تشبع شرائي جماعي" : ""}`, measured: "≈51.4–55.2%" });
  // E4b trend power: signed body / ATR(EMA14 of TR) over 10 candles > 4 -> fade the push
  const tr = b.map((x, i) => i === 0 ? x.h - x.l : Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)));
  const A = emaSeries(tr, 14);
  let tp = 0; for (let i = Math.max(0, n - 10); i < n; i++) tp += A[i] > 0 ? (b[i].c - b[i].o) / A[i] : 0;
  const pushMin = micro ? 3 : 4;                                   // seconds frames: a 3-ATR push is already an over-extension
  const e4 = flat ? 0 : tp > pushMin ? 1 : tp < -pushMin ? -1 : 0;
  votes.push({ key: "f_power", label: "قوة ضغط الاتجاه (10 شموع)", vote: (-e4) as -1 | 0 | 1,
    detail: `${tp >= 0 ? "+" : ""}${tp.toFixed(1)} ATR${e4 ? " ← دفع مفرط، ارتداد" : ""}`, measured: "ارتداد ≈52.4–53.5%" });
  // Info only (measured no edge either way): Stochastic 5/8/14 fusion
  const st = (k: number) => { const s = b.slice(-k); const hh = Math.max(...s.map(x => x.h)), ll = Math.min(...s.map(x => x.l)); return hh === ll ? 50 : (100 * (last.c - ll)) / (hh - ll); };
  const ks = [5, 8, 14].map(st);
  votes.push({ key: "f_stoch", label: "اندماج ستوكاستيك 5/8/14", vote: 0,
    detail: `${ks.map(x => x.toFixed(0)).join(" / ")} (معلومة — قيس بلا أفضلية)`, measured: "≈49–51%" });
  const score = votes.reduce((a, v) => a + v.vote, 0);
  return { votes, score };
}

// ── Confluence layer (NEW) ──────────────────────────────────────────────────
// Four strategies that are INDEPENDENT of the measured core 4 (so they add real
// information instead of restating the EMAs). They are logic-based microstructure
// reads — NOT separately back-measured — so they refine confidence and context and
// feed the AI, but they never replace the core fusion score (SUPER's "3/4" rule
// still means 3 of the 4 measured engines). Each votes for the DIRECTION (+1 = صاعد).
//   c_bb  : Bollinger(20,2) stretch — a close at/through a band fades back to the mean.
//   c_div : regular RSI(14) divergence over the last ~22 bars (price extreme, RSI not).
//   c_rej : rejection wick (pin bar) at a local 20-bar extreme.
//   c_run : candle exhaustion — >= 5 same-colour candles in a row fade.
const smaLast = (c: number[], n: number) => { const s = c.slice(-n); return s.reduce((a, x) => a + x, 0) / s.length; };
const stdevLast = (c: number[], n: number) => { const s = c.slice(-n); const m = s.reduce((a, x) => a + x, 0) / s.length; return Math.sqrt(s.reduce((a, x) => a + (x - m) ** 2, 0) / s.length); };
function rsiSeriesW(c: number[], n: number): number[] {
  const out = new Array(c.length).fill(50); let au = 0, ad = 0;
  for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; au = (au * (n - 1) + Math.max(d, 0)) / n; ad = (ad * (n - 1) + Math.max(-d, 0)) / n; out[i] = 100 - 100 / (1 + au / (ad === 0 ? 1e-12 : ad)); }
  return out;
}
// Frame tiers — small frames (seconds, 1m, 2m) are noisier and move faster, so they get
// SHORTER, more sensitive windows and tighter triggers; larger frames keep standard values.
export type FrameTier = "micro" | "small" | "normal";
export const frameTier = (sec: number): FrameTier => (sec < 60 ? "micro" : sec <= 120 ? "small" : "normal");
interface ConfParams { bbN: number; bbK: number; divW: number; runMin: number; wick: number; divGap: number }
const confParams = (tier: FrameTier): ConfParams =>
  tier === "micro" ? { bbN: 14, bbK: 1.8, divW: 14, runMin: 4, wick: 0.50, divGap: 1.5 }
    : tier === "small" ? { bbN: 16, bbK: 1.9, divW: 18, runMin: 4, wick: 0.52, divGap: 2 }
      : { bbN: 20, bbK: 2.0, divW: 22, runMin: 5, wick: 0.55, divGap: 3 };

export interface ConfluenceSig { key: string; label: string; vote: -1 | 0 | 1; detail: string }
export function confluenceEngines(b: Bar[], frameSec = 60): { signals: ConfluenceSig[]; net: number } {
  const p = confParams(frameTier(frameSec));
  const n = b.length, sigs: ConfluenceSig[] = [];
  const last = b[n - 1], c = b.map(x => x.c);
  const flat = !last || n < p.bbN || last.h === last.l;
  // c_bb — Bollinger stretch (window/σ tighter on small frames)
  {
    let vote: -1 | 0 | 1 = 0, detail = "داخل النطاق";
    if (!flat) {
      const m = smaLast(c, p.bbN), sd = stdevLast(c, p.bbN) || 1e-12, up = m + p.bbK * sd, lo = m - p.bbK * sd;
      const pb = (last.c - lo) / (up - lo);                       // %b
      if (last.c >= up) { vote = -1; detail = `فوق النطاق العلوي (%b ${(pb * 100).toFixed(0)}) ← ارتداد هابط`; }
      else if (last.c <= lo) { vote = 1; detail = `تحت النطاق السفلي (%b ${(pb * 100).toFixed(0)}) ← ارتداد صاعد`; }
      else detail = `%b ${(pb * 100).toFixed(0)}`;
    }
    sigs.push({ key: "c_bb", label: `بولينجر (${p.bbN},${p.bbK})`, vote, detail });
  }
  // c_div — RSI divergence (shorter RSI + window on small frames for faster response)
  {
    let vote: -1 | 0 | 1 = 0, detail = "لا دايفرجنس";
    const rsN = frameTier(frameSec) === "micro" ? 7 : frameTier(frameSec) === "small" ? 9 : 14;
    const W = Math.min(p.divW, n);
    if (W >= 10) {
      const seg = b.slice(-W), rs = rsiSeriesW(c, rsN).slice(-W), h = Math.floor(W / 2);
      const amax = (a: number[]) => a.reduce((bi, v, i) => (v > a[bi] ? i : bi), 0);
      const amin = (a: number[]) => a.reduce((bi, v, i) => (v < a[bi] ? i : bi), 0);
      const hiA = amax(seg.slice(0, h).map(x => x.h)), hiB = h + amax(seg.slice(h).map(x => x.h));
      const loA = amin(seg.slice(0, h).map(x => x.l)), loB = h + amin(seg.slice(h).map(x => x.l));
      if (seg[hiB].h > seg[hiA].h && rs[hiB] < rs[hiA] - p.divGap) { vote = -1; detail = `قمة أعلى وRSI${rsN} أدنى (${rs[hiA].toFixed(0)}→${rs[hiB].toFixed(0)}) ← دايفرجنس هابط`; }
      else if (seg[loB].l < seg[loA].l && rs[loB] > rs[loA] + p.divGap) { vote = 1; detail = `قاع أدنى وRSI${rsN} أعلى (${rs[loA].toFixed(0)}→${rs[loB].toFixed(0)}) ← دايفرجنس صاعد`; }
    }
    sigs.push({ key: "c_div", label: "دايفرجنس RSI", vote, detail });
  }
  // c_rej — rejection wick at a local extreme
  {
    let vote: -1 | 0 | 1 = 0, detail = "لا ذيل رفض";
    if (!flat) {
      const range = last.h - last.l, body = Math.abs(last.c - last.o);
      const upper = last.h - Math.max(last.o, last.c), lower = Math.min(last.o, last.c) - last.l;
      const w = b.slice(-Math.min(20, n)), hi = Math.max(...w.map(x => x.h)), lo = Math.min(...w.map(x => x.l));
      if (range > 0 && upper > p.wick * range && upper > 2 * body && last.h >= hi - 1e-12) { vote = -1; detail = "ذيل علوي يرفض القمة ← هابط"; }
      else if (range > 0 && lower > p.wick * range && lower > 2 * body && last.l <= lo + 1e-12) { vote = 1; detail = "ذيل سفلي يرفض القاع ← صاعد"; }
    }
    sigs.push({ key: "c_rej", label: "ذيل الرفض (Pin)", vote, detail });
  }
  // c_run — consecutive same-colour exhaustion (fewer candles trigger it on small frames)
  {
    let vote: -1 | 0 | 1 = 0, cnt = 0, detail = "لا تتابع";
    if (!flat) {
      const col = (x: Bar) => Math.sign(x.c - x.o), k = col(last);
      if (k !== 0) { cnt = 1; for (let i = n - 2; i >= 0 && col(b[i]) === k; i--) cnt++; }
      if (cnt >= p.runMin) { vote = (k > 0 ? -1 : 1) as -1 | 1; detail = `${cnt} شموع ${k > 0 ? "خضراء" : "حمراء"} متتالية ← إرهاق، ارتداد`; }
      else detail = `${cnt} متتالية`;
    }
    sigs.push({ key: "c_run", label: "إرهاق التتابع", vote, detail });
  }
  return { signals: sigs, net: sigs.reduce((a, s) => a + s.vote, 0) };
}

/** Volatility regime filter: flags a market too flat to trade (dead ticks / squeeze). */
export function volRegime(b: Bar[]): { flat: boolean; detail: string } {
  const n = b.length;
  if (n < 30) return { flat: false, detail: "" };
  const a = atr(b, 14), rng = b.slice(-20);
  const avgBody = rng.reduce((s, x) => s + Math.abs(x.c - x.o), 0) / rng.length;
  const span = Math.max(...rng.map(x => x.h)) - Math.min(...rng.map(x => x.l));
  const flat = a > 0 && avgBody < a * 0.25 && span < a * 3;         // tiny bodies + narrow 20-bar span
  return { flat, detail: flat ? "سوق هادئ جداً (أجسام صغيرة) — جودة أقل" : "تقلّب طبيعي" };
}

function sessionNow(d = new Date()): { name: string; liquid: boolean } {
  const h = d.getUTCHours();
  const london = h >= 7 && h < 16, ny = h >= 12 && h < 21, tokyo = h >= 0 && h < 9, sydney = h >= 21 || h < 6;
  if (london && ny) return { name: "لندن + نيويورك (سيولة عالية)", liquid: true };
  if (london) return { name: "لندن", liquid: true };
  if (ny) return { name: "نيويورك", liquid: true };
  if (tokyo) return { name: "طوكيو", liquid: false };
  if (sydney) return { name: "سيدني (سيولة منخفضة)", liquid: false };
  return { name: "بين الجلسات", liquid: false };
}

const sgn = (x: number): -1 | 0 | 1 => (x > 0 ? 1 : x < 0 ? -1 : 0);
/** Strict agreement: every required voter must have a directional vote and all votes must match. */
function unanimous(votes: number[]): -1 | 0 | 1 {
  if (!votes.length || votes.some(v => v !== -1 && v !== 1)) return 0;
  return votes.every(v => v === votes[0]) ? (votes[0] as -1 | 1) : 0;
}

// ── storage: Postgres when available, memory otherwise ──────────────────────
let schemaReady = false;
const mem: BotTrade[] = [];
async function ensureSchema(): Promise<void> {
  if (!db || schemaReady) return;
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "signalBotTrades" (
      "id" serial PRIMARY KEY, "userId" integer, "pair" varchar(10) NOT NULL, "frame" varchar(4) NOT NULL,
      "frameSec" integer NOT NULL, "durationSec" integer NOT NULL, "durationBy" varchar(6) NOT NULL DEFAULT 'frame',
      "direction" varchar(6) NOT NULL, "confidence" integer NOT NULL DEFAULT 0,
      "entry" double precision NOT NULL, "entryAt" bigint NOT NULL, "expiryAt" bigint NOT NULL,
      "exitPrice" double precision, "status" varchar(6) NOT NULL DEFAULT 'open', "approx" boolean NOT NULL DEFAULT false,
      "source" varchar(24), "provider" varchar(24), "reason" text, "readings" text,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`));
  await db.execute(sql.raw(`CREATE INDEX IF NOT EXISTS "signalBotTrades_user_entry" ON "signalBotTrades" ("userId", "entryAt")`));
  schemaReady = true;
}
function rowToTrade(r: any): BotTrade {
  let readings: BotReading[] = [];
  try { readings = JSON.parse(r.readings || "[]"); } catch { /* keep [] */ }
  return {
    id: Number(r.id), pair: r.pair, frame: r.frame, frameSec: Number(r.frameSec), durationSec: Number(r.durationSec),
    direction: r.direction, confidence: Number(r.confidence), entry: Number(r.entry), entryAt: Number(r.entryAt),
    expiryAt: Number(r.expiryAt), exitPrice: r.exitPrice === null || r.exitPrice === undefined ? null : Number(r.exitPrice),
    status: r.status, approx: !!r.approx, source: r.source ?? "", provider: r.provider ?? "", reason: r.reason ?? "",
    readings, durationBy: r.durationBy === "ai" ? "ai" : "frame",
  };
}
async function insertTrade(userId: number, t: Omit<BotTrade, "id">): Promise<number> {
  if (db) {
    await ensureSchema();
    const res: any = await db.execute(sql`INSERT INTO "signalBotTrades"
      ("userId","pair","frame","frameSec","durationSec","durationBy","direction","confidence","entry","entryAt","expiryAt","status","source","provider","reason","readings")
      VALUES (${userId}, ${t.pair}, ${t.frame}, ${t.frameSec}, ${t.durationSec}, ${t.durationBy}, ${t.direction}, ${t.confidence},
              ${t.entry}, ${t.entryAt}, ${t.expiryAt}, 'open', ${t.source}, ${t.provider}, ${t.reason}, ${JSON.stringify(t.readings)})
      RETURNING "id"`);
    return Number((res.rows ?? res)[0]?.id ?? 0);
  }
  const id = mem.length + 1; mem.push({ ...t, id, ...({ userId } as any) }); return id;
}
async function getTrade(userId: number, id: number): Promise<BotTrade | null> {
  if (db) {
    await ensureSchema();
    const res: any = await db.execute(sql`SELECT * FROM "signalBotTrades" WHERE "id" = ${id} AND "userId" = ${userId} LIMIT 1`);
    const r = (res.rows ?? res)[0];
    return r ? rowToTrade(r) : null;
  }
  const t = mem.find(x => x.id === id && (x as any).userId === userId);
  return t ? { ...t } : null;
}
async function listTrades(userId: number, sinceMs: number): Promise<BotTrade[]> {
  if (db) {
    await ensureSchema();
    const res: any = await db.execute(sql`SELECT * FROM "signalBotTrades" WHERE "userId" = ${userId} AND "entryAt" >= ${sinceMs} ORDER BY "entryAt" ASC LIMIT 2000`);
    return (res.rows ?? res).map(rowToTrade);
  }
  return mem.filter(x => (x as any).userId === userId && x.entryAt >= sinceMs).map(x => ({ ...x }));
}

// Win/loss settlement was removed on the owner's request: the owner enters at a time of their own
// choosing (e.g. a 3-minute signal entered after 1/2/5 minutes), so a fixed-expiry verdict and its
// statistics are misleading. Signals are journaled as a LOG only — no win/loss, no streaks, no rates.

// ── analysis ────────────────────────────────────────────────────────────────
export interface BotAnalysis {
  trade: BotTrade; pairLabel: string; frameLabel: string; decimals: number; price: number;
  levels: { price: number; side: "support" | "resistance"; tf: string; tier: string }[];
  spark: number[]; breakevenWr: number; aiUsed: boolean; fusionScore: number; confluenceNet: number;
  signal: "HIGHER" | "LOWER" | "NEUTRAL"; neutral: boolean;
  consensus: { agree: number; oppose: number; frameDir: -1 | 0 | 1; lowerFrame: string | null; higherFrame: string | null; lowerDir: -1 | 0 | 1 | null; higherDir: -1 | 0 | 1 | null };
}

export async function analyzeSignal(userId: number, pair: string, frame: BotFrame, durationBy: "frame" | "ai"): Promise<BotAnalysis> {
  const symbol = BOT_PAIRS[pair];
  if (!symbol) throw new Error("زوج غير مدعوم");
  const frameSec = BOT_FRAMES[frame];
  if (!frameSec) throw new Error("فريم غير مدعوم");
  startQuotexFeed();
  if (isOtc(pair) && !otcLive()) throw new Error(quotexStatus().configured ? `أزواج OTC غير متصلة الآن (Quotex: ${quotexStatus().status}${quotexStatus().lastError ? " — " + quotexStatus().lastError : ""})` : "أزواج OTC غير مفعّلة — أضف QUOTEX_SSID (رمز جلسة حساب Quotex التجريبي) في Railway");
  if (isOtc(pair)) {
    // ask the Quotex page for this pair now (follow + seconds history) and wait briefly for its data
    await otcEnsure(pair, frameSec < 60 ? frameSec : 0, frameSec < 60 ? 60 : 0);
    if (!otcAssetOpen(pair)) {
      const listed = otcPairsState().find(x => x.id === pair);
      throw new Error(listed && listed.flag === false
        ? `${symbol} مغلق في Quotex الآن — لا إشارة على زوج مغلق`
        : `لا تصل أسعار ${symbol} من صفحة Quotex الآن — أبقِ صفحة Quotex مفتوحة وجرّب بعد ثوانٍ`);
    }
  }
  if (!pairOpen(pair)) throw new Error("سوق الفوركس مغلق الآن (عطلة نهاية الأسبوع) — يعمل من الأحد 21:00 إلى الجمعة 21:00 UTC. BTC/USD وETH/USD متاحان الآن 24/7");
  startLiveFeed();
  const nowSec = Math.floor(Date.now() / 1000);
  const isSec = frameSec < 60;
  if (isSec && !liveTick(symbol, 5_000)) throw new Error("لا يوجد بث أسعار حي لحظي لهذا الزوج الآن — فريمات الثواني تحتاجه. جرّب فريم دقيقة أو أكثر");

  // frame bars + context bars (levels / EMA200) + higher-timeframe trend
  const ctxInterval = frameSec <= 180 ? "1min" : frameSec === 300 ? "5min" : "15min";
  const ctxBase = frameSec <= 180 ? 60 : frameSec;
  // higher-TF trend, PROPORTIONAL to the trading frame (not a fixed 1h): a 5s trade reads a 5-min trend,
  // a 1-2m trade a 15-min trend, etc. — so "the trend" means something at the scale you actually trade.
  const trendInterval = frameSec < 60 ? "5min" : frameSec <= 120 ? "15min" : frameSec >= 900 ? "4h" : "1h";
  const [ctx, htf] = await Promise.all([
    closedBars(symbol, ctxInterval, ctxInterval === "1min" ? 600 : 300),
    closedBars(symbol, trendInterval, 120),
  ]);
  // Seconds analyses use their own closed tick/Quotex candles. Requiring 60 one-minute
  // context bars here accidentally blocked valid seconds data after bridge startup.
  if (!isSec && ctx.length < 60) throw new Error("بيانات الشموع غير كافية الآن — حاول بعد لحظات");
  // OTC seconds frames: Quotex's own 5s/10s/15s/30s candles (bridged history + live ticks) — no warm-up
  const otcSec = isSec && isOtc(pair) ? await quotexCandles(pair, frameSec, 150) : [];
  const bars = isSec ? (otcSec.length >= 20 ? otcSec : tickBars(symbol, frameSec, 150)) : frameSec === 60 || frameSec === 300 || frameSec === 900 ? ctx : aggregate(ctx, frameSec, nowSec);
  if (bars.length < 20) throw new Error(isSec ? "البث الحي بدأ للتو — انتظر دقيقة حتى تتكوّن شموع الثواني" : "بيانات غير كافية");
  const closes = bars.map(b => b.c), ctxCloses = ctx.map(b => b.c);
  const pip = pipOf(pair), dec = decimalsOf(pair);
  const tier = frameTier(frameSec);
  const live = liveTick(symbol);
  const px = live?.price ?? closes[closes.length - 1];
  const pipsTxt = (x: number) => `${(x / pip).toFixed(1)} نقطة`;

  // Reversal / S-R lines adapted to the TRADING frame: on seconds frames the 1-min pivots are far too
  // coarse, so the levels come from the frame's own candles (recent swing structure) instead of 1-min.
  const lvlBars = isSec && bars.length >= 80 ? bars : ctx;
  const lvlBase = isSec && bars.length >= 80 ? frameSec : ctxBase;
  const lvlAtr = atr(lvlBars);
  let mr: MarketReading | null = null;
  try { mr = computeMarketReading(lvlBars.map(b => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c })), lvlBase, dec); } catch { mr = null; }

  const R: BotReading[] = [];
  // 1) higher-timeframe trend
  {
    const hc = htf.map(b => b.c);
    let lean: -1 | 0 | 1 = 0, v = "غير متاح";
    if (hc.length >= 50) {
      const e20 = emaLast(hc, 20), e50 = emaLast(hc, 50), last = hc[hc.length - 1];
      lean = last > e20 && e20 > e50 ? 1 : last < e20 && e20 < e50 ? -1 : 0;
      v = lean > 0 ? "صاعد" : lean < 0 ? "هابط" : "عرضي";
    }
    R.push({ key: "trend", label: `الاتجاه · ${trendInterval}`, value: v, lean });
  }
  // 2) nearest statistical support / resistance
  {
    const s = mr?.nearestSupport, r = mr?.nearestResistance;
    const ds = s ? px - s.price : Infinity, dr = r ? r.price - px : Infinity;
    let lean: -1 | 0 | 1 = 0, v = "لا مستوى قريب";
    if (ds < dr && s) { v = `دعم ${s.tf} على بعد ${pipsTxt(ds)}`; lean = s.distAtr <= 1 ? 1 : 0; }
    else if (r) { v = `مقاومة ${r.tf} على بعد ${pipsTxt(dr)}`; lean = r.distAtr <= 1 ? -1 : 0; }
    R.push({ key: "level", label: "الدعم / المقاومة", value: v, lean });
  }
  // 3) move over the last frame
  {
    const b = bars[bars.length - 1]; const mv = b.c - b.o;
    R.push({ key: "move", label: `الحركة خلال ${frame}`, value: `${mv >= 0 ? "+" : ""}${(mv / pip).toFixed(1)} نقطة`, lean: Math.abs(mv) < pip * 0.1 ? 0 : sgn(mv) });
  }
  // 4) momentum (MACD histogram + its slope)
  {
    const m = macdHist(closes); const rising = m.h > m.prev;
    const lean: -1 | 0 | 1 = m.h > 0 && rising ? 1 : m.h < 0 && !rising ? -1 : 0;
    R.push({ key: "momentum", label: "الزخم", value: lean > 0 ? "صاعد يتسارع" : lean < 0 ? "هابط يتسارع" : m.h > 0 ? "صاعد يتباطأ" : "هابط يتباطأ", lean });
  }
  // 5) session
  {
    const s = sessionNow();
    R.push({ key: "session", label: "الجلسة", value: s.name, lean: 0 });
  }
  // 6) Adaptive EMA trend on the TRADING frame (NOT a fixed 50/200 on 1-min bars, which for a seconds
  //    trade would be 50-200 minutes). Periods scale with the frame tier for speed on small frames.
  {
    const ep = tier === "micro" ? { f: 9, s: 30 } : tier === "small" ? { f: 12, s: 40 } : { f: 21, s: 55 };
    let lean: -1 | 0 | 1 = 0, v = "غير كافٍ";
    if (closes.length >= ep.s) {
      const ef = emaLast(closes, ep.f), es = emaLast(closes, ep.s), last = closes[closes.length - 1];
      lean = last > ef && ef > es ? 1 : last < ef && ef < es ? -1 : 0;
      v = `EMA${ep.f}/${ep.s} (${frame}) — ${lean > 0 ? "صاعد" : lean < 0 ? "هابط" : "عرضي"}`;
    }
    R.push({ key: "ema", label: `EMA ${ep.f}/${ep.s}`, value: v, lean });
  }
  // 7) price at a level
  {
    const a = mr?.atLevel; const at = lvlAtr;
    let lean: -1 | 0 | 1 = 0, v = "ليس عند مستوى";
    if (a) { lean = a.side === "support" ? 1 : -1; v = `عند ${a.side === "support" ? "دعم" : "مقاومة"} ${a.tf} درجة ${a.tier}`; }
    else if (mr && at > 0) {
      const near = mr.levels.filter(l => Math.abs(l.price - px) <= 0.3 * at).sort((x, y) => Math.abs(x.price - px) - Math.abs(y.price - px))[0];
      if (near) { lean = near.side === "support" ? 1 : -1; v = `قرب ${near.side === "support" ? "دعم" : "مقاومة"} ${near.tf} درجة ${near.tier}`; }
    }
    R.push({ key: "atLevel", label: "السعر عند مستوى", value: v, lean });
  }
  // 8) RSI(14) on the frame + extreme tags
  {
    const r = rsi(closes, 14);
    const hot = (mr?.extremes ?? []).filter(e => e.state).map(e => e.label.split(" ")[0]);
    R.push({ key: "rsi", label: `RSI ${r.toFixed(0)}`, value: hot.length ? `قيم متطرفة: ${hot.slice(0, 3).join("، ")}` : r > 70 ? "تشبع شرائي" : r < 30 ? "تشبع بيعي" : "محايد", lean: r < 30 ? 1 : r > 70 ? -1 : 0 });
  }

  // Context score — kept ONLY to inform the AI. The DECISION uses NO weights (owner's rule): every
  // directional voter must agree (unanimous), and the adjacent frames must agree too — see below.
  const W: Record<string, number> = { trend: 1, level: 1, move: 0.5, momentum: 1, session: 0, ema: 1, atLevel: 1.5, rsi: 1 };
  const score = R.reduce((a, x) => a + W[x.key] * x.lean, 0);
  const fusion = fusionEngines(bars, frameSec);
  const conf = confluenceEngines(bars, frameSec);
  const reg = volRegime(bars);
  const strength = Math.abs(fusion.score);
  const measuredTxt = strength >= 2 ? "تلاقٍ قوي" : strength === 1 ? "تلاقٍ ضعيف" : "لا تلاقي";
  const tierTxt = tier === "micro" ? "فريم ثوانٍ — حساسية عالية (قيم أقصر، عتبات أضيق)" : tier === "small" ? "فريم صغير 1–2د — حساسية مرفوعة" : "فريم عادي — قيم قياسية";
  // filled by the unanimous consensus after the AI vote:
  let direction: "HIGHER" | "LOWER" = "HIGHER", confidence = 50, provider = "consensus", reason = "";
  let candles = 1;
  for (const v of fusion.votes) R.push({ key: v.key, label: v.label, value: v.detail, lean: v.vote });
  R.push({ key: "f_score", label: "قوة الاندماج الأساسي", value: `${fusion.score > 0 ? "+" : ""}${fusion.score} من 4 — ${measuredTxt}`, lean: (Math.sign(fusion.score) as -1 | 0 | 1) });
  for (const s of conf.signals) R.push({ key: s.key, label: s.label, value: s.detail, lean: s.vote });
  R.push({ key: "c_score", label: "تأكيد الاستراتيجيات", value: `${conf.net > 0 ? "+" : ""}${conf.net} من 4`, lean: (Math.sign(conf.net) as -1 | 0 | 1) });
  R.push({ key: "regime", label: "حالة التقلّب", value: reg.detail, lean: 0 });
  R.push({ key: "tier", label: "حساسية الفريم", value: tierTxt, lean: 0 });
  type Vote = { model: "claude" | "gemini"; label: string; dir: "HIGHER" | "LOWER"; candles: number | null; conf: number | null; reason: string };
  let cv: Vote | null = null, gv: Vote | null = null;

  // Claude + Gemini decide in parallel (always a direction); the measured fusion breaks a disagreement
  {
    const sys = `${isOtc(pair) ? "NOTE: this is a QUOTEX OTC instrument — a broker-generated price, not the interbank market. The measured facts below were measured on REAL markets and may not hold here; weigh the candles and ticks themselves. " : ""}You are a binary-options analyst for ${isOtc(pair) ? "Quotex OTC" : "LIVE forex"} pairs. You receive 8 readings, recent closed candles of the trading frame, statistical support/resistance levels and the live price.
Decide the direction of price at expiry: HIGHER or LOWER. You MUST choose one — "wait" is not allowed.
${durationBy === "ai" ? `Also choose the expiry in candles of the frame (integer 1-7): short when price sits at a level and is reacting, longer when the higher trend and momentum agree.` : `The expiry is fixed at 1 candle of the frame.`}
MEASURED FACTS (real data, 23 pairs, out-of-sample) — weigh them above textbook rules:
- At 1-5 candle expiries on M1/M5 price MEAN-REVERTS. Following momentum (fresh fast-EMA alignment, simultaneous EMA crosses, a strong 10-candle push) LOST: 47-49% win rate. Fading it won 51-53%.
- The "fusion score" below already applies that: each engine votes for the REVERSAL. Score +2..+4 / -2..-4 (strong) won about 51-53% out of sample; 0 is a coin flip.
- Higher-timeframe trend, EMA50/200 and "price at level" showed no measurable edge at these expiries; use them only as context.
- Break-even at the broker's 85% payout is 54.05%; nothing here reaches it alone, so do not invent certainty.
CONFLUENCE LAYER (NEW, logic-based, not separately measured) — four independent reads that CONFIRM or WARN, they do not override the core: Bollinger stretch, RSI divergence, rejection wick, candle-exhaustion. When the confluence net agrees with the core, conviction is higher; when it conflicts, be cautious.
FRAME SENSITIVITY: this is a ${tier === "micro" ? "MICRO (seconds)" : tier === "small" ? "SMALL (1-2 min)" : "NORMAL (>=3 min)"} frame. ${tier !== "normal" ? "Small/seconds frames are faster and noisier: the periods and thresholds were tightened for sensitivity; treat single-candle noise with care and lean on the confluence confirmation." : "Standard periods apply."}
VOLATILITY: ${reg.flat ? "market is VERY FLAT right now — low-quality conditions, prefer caution." : "normal volatility."}
FINAL BOT GATE: you are one voter, not the sole decider. The bot emits a direction only if all required indicator/strategy votes, adjacent-frame votes, and every configured AI provider agree; neutral, missing data, disagreement, or a flat regime means the final result is NEUTRAL. Your confidence number is not a measured win probability.
Default to the core fusion direction when |score| >= 2 and the confluence does not strongly conflict; deviate only with a concrete reason visible in the candles.
Reply with JSON only: {"direction":"HIGHER"|"LOWER","candles":1-7,"confidence":50-95,"reason":"one or two short sentences in Arabic"}`;
    const lastBars = bars.slice(-20).map(b => `${b.o.toFixed(dec)} ${b.h.toFixed(dec)} ${b.l.toFixed(dec)} ${b.c.toFixed(dec)}`).join("\n");
    const lv = (mr?.levels ?? []).map(l => `${l.side} ${l.tf} ${l.price.toFixed(dec)} tier ${l.tier} (${((l.price - px) / pip).toFixed(1)} pips)`).join("\n") || "none near";
    const msg = `Pair ${symbol} live · frame ${frame} · live price ${px.toFixed(dec)} · pip ${pip}
Readings:
${R.map(x => `- ${x.label}: ${x.value} (lean ${x.lean})`).join("\n")}
Context score (textbook leans, + = higher; measured ~50%): ${score.toFixed(1)}
CORE FUSION SCORE (measured reversal engines, + = higher): ${fusion.score} of 4
${fusion.votes.map(v => `- ${v.key}: vote ${v.vote} — ${v.detail}`).join("\n")}
CONFLUENCE NET (logic-based confirmation, + = higher): ${conf.net} of 4
${conf.signals.map(s => `- ${s.key}: vote ${s.vote} — ${s.detail}`).join("\n")}
Volatility regime: ${reg.detail}
Levels:
${lv}
Last 20 closed ${frame} candles (O H L C, oldest first):
${lastBars}`;
    const ask = async (slot: AIProvider, model: Vote["model"], label: string): Promise<Vote | null> => {
      try {
        const res = await Promise.race([
          callProvider(slot, sys, msg),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("AI timeout")), 25_000)),
        ]);
        const m = String(res.content || "").match(/\{[\s\S]*\}/);
        if (!m) return null;
        let j: any;
        try { j = JSON.parse(m[0]); }
        catch {                                                   // model emitted a broken \u escape / control char: repair once
          try { j = JSON.parse(m[0].replace(/\\u(?![0-9a-fA-F]{4})/g, "\\\\u").replace(/[\u0000-\u001f]+/g, " ")); }
          catch { const d = m[0].match(/"direction"\s*:\s*"(HIGHER|LOWER)"/); if (!d) return null; j = { direction: d[1] }; }
        }
        if (j.direction !== "HIGHER" && j.direction !== "LOWER") return null;
        const c = Math.round(Number(j.candles)), cf = Math.round(Number(j.confidence));
        return {
          model, label, dir: j.direction, candles: c >= 1 && c <= 7 ? c : null, conf: cf >= 1 && cf <= 100 ? cf : null,
          reason: typeof j.reason === "string" ? j.reason.trim().slice(0, 220) : "",
        };
      } catch (e: any) {
        const m = String(e?.message ?? "");
        console.warn(`[SignalBot] ${model}:`, m.slice(0, 100));
        aiErr[model] = /401|403|invalid x-api-key|API key not valid|authentication/i.test(m) ? "مفتاح مرفوض (401) — حدّث المفتاح في Railway"
          : /429|quota|credit/i.test(m) ? "نفدت الحصة/الرصيد"
          : /timeout/i.test(m) ? "تأخر أكثر من 25 ثانية" : "لم يرد";
        return null;
      }
    };
    const aiErr: Partial<Record<Vote["model"], string>> = {};
    // Gemini only with its OWN key (callProvider would otherwise answer with another model under its name);
    // Gemini Flash on every frame: in production Gemini 2.5 Pro exceeded the 25 s budget (thinking +
    // retries -> "AI timeout") and exhausted the free-tier quota (429) within minutes.
    const gSlot: AIProvider = "gemini";
    const claudeReady = hasNativeKey("claude"), geminiReady = hasNativeKey(gSlot);
    [cv, gv] = await Promise.all([
      claudeReady ? ask("claude", "claude", "Claude") : Promise.resolve(null),
      geminiReady ? ask(gSlot, "gemini", gSlot === "gemini" ? "Gemini Flash" : "Gemini Pro") : Promise.resolve(null),
    ]);
    const word = (d: "HIGHER" | "LOWER") => (d === "HIGHER" ? "صاعد" : "هابط");
    const vReading = (key: string, label: string, v: Vote | null, missing: string): BotReading =>
      v ? { key, label: v.label, value: `${word(v.dir)}${v.conf ? ` · تقدير النموذج ${v.conf}% (غير معاير)` : ""}`, lean: v.dir === "HIGHER" ? 1 : -1 }
        : { key, label, value: missing, lean: 0 };
    R.push(vReading("m_claude", "Claude", cv, aiErr.claude ?? "لم يرد"));
    R.push(vReading("m_gemini", "Gemini", gv, geminiReady ? (aiErr.gemini ?? "لم يرد") : "غير مفعّل — أضف GEMINI_API_KEY في Railway"));
    // AI is just two more voters in the unanimous consensus below (no weighting, no tie-breaking).
    const agreeTxt = cv && gv ? (cv.dir === gv.dir ? `النموذجان متفقان: ${word(cv.dir)}` : "النموذجان مختلفان")
      : cv || gv ? `نموذج واحد (${(cv ?? gv)!.label}): ${word((cv ?? gv)!.dir)}`
        : (geminiReady ? "لا رد من النماذج" : "النماذج غير مفعّلة");
    R.push({ key: "m_agree", label: "رأي الذكاء الاصطناعي", value: agreeTxt, lean: 0 });
  }

  // ===== Strict unanimous decision: neutral/missing votes do not count as agreement =====
  // Directional voters: four core engines, four confluence strategies, EMA, HTF trend,
  // nearby S/R, current-frame move, MACD momentum, RSI, and every configured AI provider.
  // Stochastic remains informational because it has no measured edge. Flat regime is a veto.
  const stratVotes = [...fusion.votes.filter(v => v.key !== "f_stoch").map(v => v.vote), ...conf.signals.map(s => s.vote)];
  const BASE_VOTER_KEYS = ["trend", "ema", "level", "atLevel", "move", "momentum", "rsi"];
  const baseVotes = R.filter(r => BASE_VOTER_KEYS.includes(r.key)).map(r => r.lean);
  const claudeReady = hasNativeKey("claude"), geminiReady = hasNativeKey("gemini");
  const aiComplete = (claudeReady || geminiReady) && (!claudeReady || !!cv) && (!geminiReady || !!gv);
  const aiVotes = [cv, gv].filter((v): v is Vote => !!v).map(v => (v.dir === "HIGHER" ? 1 : -1));
  const durationVotes = [...(claudeReady ? [cv?.candles] : []), ...(geminiReady ? [gv?.candles] : [])];
  const durationComplete = durationBy !== "ai" || (aiComplete && durationVotes.length > 0 && durationVotes.every(v => v !== undefined && v === durationVotes[0]));
  if (durationBy === "ai" && durationComplete) candles = durationVotes[0] ?? 1;
  const voters = [...stratVotes, ...baseVotes, ...aiVotes];
  const pos = voters.filter(v => v > 0).length, neg = voters.filter(v => v < 0).length;
  const frameDir: -1 | 0 | 1 = unanimous(voters);
  const ladder = Object.keys(BOT_FRAMES);
  const li = ladder.indexOf(frame);
  const lowerF = li > 0 ? ladder[li - 1] : null, higherF = li >= 0 && li < ladder.length - 1 ? ladder[li + 1] : null;
  const neighborDir = async (nf: string | null): Promise<-1 | 0 | 1 | null> => {
    if (!nf) return null;
    try {
      const nb = await frameBars(pair, nf as BotFrame);
      if (nb.length < 60) return null;
      const nsec = BOT_FRAMES[nf];
      const vs = [...fusionEngines(nb, nsec).votes.filter(v => v.key !== "f_stoch").map(v => v.vote), ...confluenceEngines(nb, nsec).signals.map(s => s.vote)];
      return unanimous(vs);
    } catch { return null; }
  };
  const [lowerDir, higherDir] = await Promise.all([neighborDir(lowerF), neighborDir(higherF)]);
  const lowerOK = lowerF === null || (lowerDir !== null && lowerDir !== 0 && lowerDir === frameDir);
  const higherOK = higherF === null || (higherDir !== null && higherDir !== 0 && higherDir === frameDir);
  const neutral = frameDir === 0 || !aiComplete || !durationComplete || reg.flat || !lowerOK || !higherOK;
  const signalDir: "HIGHER" | "LOWER" | "NEUTRAL" = neutral ? "NEUTRAL" : frameDir > 0 ? "HIGHER" : "LOWER";
  direction = frameDir > 0 ? "HIGHER" : frameDir < 0 ? "LOWER" : (pos >= neg ? "HIGHER" : "LOWER");
  const agreeCount = frameDir === 0 ? Math.max(pos, neg) : voters.length;
  const agreeing = frameDir > 0 ? pos : frameDir < 0 ? neg : Math.max(pos, neg);
  const opposing = frameDir > 0 ? neg : frameDir < 0 ? pos : Math.min(pos, neg);
  // This is a rule-satisfaction display, not a calibrated probability of winning.
  confidence = neutral ? 50 : Math.min(92, 55 + agreeCount * 2);
  const dirWord = (d: -1 | 0 | 1 | null) => (d === 1 ? "صاعد" : d === -1 ? "هابط" : d === null ? "—" : "محايد");
  const arLabel = (f: string | null) => (f ? (FRAME_LABEL_AR[f] ?? f) : "لا يوجد");
  R.push({ key: "consensus", label: "إجماع المؤشرات", value: neutral ? `لا إجماع — ${pos} شراء / ${neg} بيع` : `إجماع تام: ${agreeCount} متفق · 0 معارض`, lean: neutral ? 0 : frameDir });
  R.push({ key: "mtf", label: "توافق الفريمات", value: `${arLabel(lowerF)}: ${dirWord(lowerDir)} · ${arLabel(frame)}: ${dirWord(frameDir)} · ${arLabel(higherF)}: ${dirWord(higherDir)}`, lean: neutral ? 0 : frameDir });
  reason = neutral
    ? `محايد — يوجد صوت محايد/متعارض أو بيانات ناقصة أو سوق مسطح${!aiComplete ? " أو رد AI مطلوب مفقود" : ""}${!durationComplete ? " أو لم يتفق AI على مدة صالحة" : ""}${!lowerOK || !higherOK ? " أو فريم مجاور غير متفق/غير متاح" : ""} (${pos} شراء / ${neg} بيع).`
    : `✅ إجماع تام: ${agreeCount} مؤشراً/استراتيجية بلا معارض، والفريمان المجاوران (${arLabel(lowerF)}، ${arLabel(higherF)}) ${signalDir === "HIGHER" ? "صاعدان" : "هابطان"}.`;

  // entry = the live tick NOW (after the analysis), expiry = entry + N candles of the frame
  const entryTick = liveTick(symbol, 5_000);
  let entry = entryTick?.price ?? NaN, source = entryTick?.source ?? "";
  if (!isFinite(entry)) {
    if (isSec) throw new Error("انقطع البث الحي لحظة الدخول — أعد المحاولة");
    const rt = await fetchRealtimePrice(symbol, { skipTwelveData: true }).catch(() => null);
    if (!rt) throw new Error("تعذّر الحصول على السعر الحي للدخول");
    entry = rt.price; source = rt.source;
  }
  const entryAt = Date.now();
  const durationSec = frameSec * candles;
  const base: Omit<BotTrade, "id"> = {
    pair, frame, frameSec, durationSec, direction, confidence, entry, entryAt, expiryAt: entryAt + durationSec * 1000,
    exitPrice: null, status: "open", approx: false, source, provider, reason, readings: R, durationBy,
  };
  // A neutral result is NOT a signal, so it is not journaled; only an actual BUY/SELL enters the log.
  const id = neutral ? 0 : await insertTrade(userId, base);
  const trade: BotTrade = { ...base, id };

  return {
    trade, pairLabel: symbol, frameLabel: frame, decimals: dec, price: entry,
    levels: (mr?.levels ?? []).map(l => ({ price: l.price, side: l.side, tf: l.tf, tier: l.tier })),
    spark: closes.slice(-40), breakevenWr: BREAKEVEN_WR, aiUsed: !!(cv || gv), fusionScore: fusion.score, confluenceNet: conf.net,
    signal: signalDir, neutral,
    consensus: { agree: agreeing, oppose: opposing, frameDir, lowerFrame: lowerF, higherFrame: higherF, lowerDir, higherDir },
  };
}

// ── Opportunities scanner: the same fusion engines over every live pair ─────
export interface ScanRow {
  pair: string; label: string; score: number; direction: "HIGHER" | "LOWER" | null;
  votes: { key: string; vote: number; detail: string }[]; price: number | null; decimals: number; barTime: number;
  conf: number; conviction: number; confVotes: { key: string; vote: number; detail: string }[]; flat: boolean;
  consensus: "HIGHER" | "LOWER" | null;
}
export interface ScanResult { frame: string; at: number; strongMin: number; rows: ScanRow[]; errors: number; fxClosed: boolean; warmingUp: number; market: MarketFilter }
export type MarketFilter = "all" | "live" | "otc";
const scanCache = new Map<string, ScanResult>();

/** Closed bars of a frame for one pair (seconds frames from live ticks). */
async function frameBars(pair: string, frame: BotFrame): Promise<Bar[]> {
  const symbol = BOT_PAIRS[pair]; const sec = BOT_FRAMES[frame];
  if (sec < 60) {
    if (isOtc(pair)) { const q = await quotexCandles(pair, sec, 150); if (q.length >= 60) return q; }
    return tickBars(symbol, sec, 150);
  }
  const interval = sec <= 180 ? "1min" : sec === 300 ? "5min" : "15min";
  const base = await closedBars(symbol, interval, interval === "1min" ? 600 : 300);
  return sec === 60 || sec === 300 || sec === 900 ? base : aggregate(base, sec, Math.floor(Date.now() / 1000));
}

/**
 * Scan all live pairs on one frame. The result is cached until the frame's next
 * candle closes (and at least 10 s), so many viewers do not multiply feed calls.
 */
export async function scanOpportunities(frame: BotFrame, market: MarketFilter = "all"): Promise<ScanResult> {
  if (!BOT_FRAMES[frame]) throw new Error("فريم غير مدعوم");
  const fxClosed = !isFxMarketOpen();                           // weekend: scan the crypto pairs only
  startLiveFeed(); startQuotexFeed();
  const sec = BOT_FRAMES[frame], now = Date.now();
  const cacheKey = `${frame}|${market}`;
  const hit = scanCache.get(cacheKey);
  if (hit && Math.floor(hit.at / (sec * 1000)) === Math.floor(now / (sec * 1000)) && now - hit.at < Math.max(10_000, sec * 1000)) return hit;
  let errors = 0, warming = 0;
  // market filter: "live" = live + crypto only, "otc" = Quotex OTC only, "all" = both (scopes the scan = faster)
  const inMarket = (p: string) => (market === "otc" ? isOtc(p) : market === "live" ? !isOtc(p) : true);
  const rows = await Promise.all(Object.keys(BOT_PAIRS).filter(p => inMarket(p) && (isOtc(p) ? otcLive() && otcAssetOpen(p) : !fxClosed || CRYPTO_PAIRS.has(p))).map(async (pair): Promise<ScanRow | null> => {
    try {
      const bars = await frameBars(pair, frame);
      if (bars.length < 60) { errors++; if (sec < 60 && bars.length > 0) warming++; return null; }
      const f = fusionEngines(bars, sec), cf = confluenceEngines(bars, sec), reg = volRegime(bars);
      const live = liveTick(BOT_PAIRS[pair]);
      const dir = f.score > 0 ? 1 : f.score < 0 ? -1 : 0;
      const cAgree = dir === 0 ? 0 : Math.sign(cf.net) === dir ? Math.min(Math.abs(cf.net), 2) : 0;
      // "all-agree" idea: unanimous strategy consensus (4 core + 4 confluence, zero opposition) — same as the manual tab's core.
      const allv = [...f.votes.filter(v => v.key !== "f_stoch").map(v => v.vote), ...cf.signals.map(s => s.vote)];
      const exactConsensus = !reg.flat ? unanimous(allv) : 0;
      const consensus: "HIGHER" | "LOWER" | null = exactConsensus === 1 ? "HIGHER" : exactConsensus === -1 ? "LOWER" : null;
      const conviction = Math.abs(f.score) + cAgree * 0.5 + (consensus ? 1.5 : 0) - (reg.flat ? 0.5 : 0);   // full consensus ranks first
      return {
        pair, label: BOT_PAIRS[pair], score: f.score, direction: consensus,
        votes: f.votes.filter(v => v.key !== "f_stoch").map(v => ({ key: v.key, vote: v.vote, detail: v.detail })),
        confVotes: cf.signals.map(s => ({ key: s.key, vote: s.vote, detail: s.detail })), conf: cf.net, conviction, flat: reg.flat, consensus,
        price: live?.price ?? bars[bars.length - 1].c, decimals: decimalsOf(pair), barTime: bars[bars.length - 1].t,
      };
    } catch { errors++; return null; }
  }));
  const out: ScanResult = {
    frame, at: now, strongMin: 2, errors, fxClosed, warmingUp: warming, market,
    // "Opportunities" means the exact 8/8 directional voters agree and the market is not flat.
    rows: rows.filter((r): r is ScanRow => !!r && r.consensus !== null).sort((a, b) => b.conviction - a.conviction || Math.abs(b.score) - Math.abs(a.score) || a.pair.localeCompare(b.pair)),
  };
  scanCache.set(cacheKey, out);
  return out;
}

/** One journaled signal (no settlement). */
export async function getSignalTrade(userId: number, id: number): Promise<BotTrade | null> {
  return getTrade(userId, id);
}

export interface SignalLog { since: number; trades: BotTrade[]; breakevenWr: number }
/** Signal LOG (no win/loss stats) — a record of the signals the bot gave, newest first. */
export async function signalLog(userId: number, scope: "today" | "all"): Promise<SignalLog> {
  const since = scope === "today" ? new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z").getTime() : 0;
  const list = await listTrades(userId, since);
  return { since, trades: list.slice(-80).reverse(), breakevenWr: BREAKEVEN_WR };
}

// ── SUPER SIGNALS ─────────────────────────────────────────────────────────────
// A pair qualifies when >= 5 of the fixed 8 SUPER frames vote the same way (sign of the measured fusion score)
// AND at least one of those agreeing frames has >= 3 of the 4 fusion engines agreeing (|score| >= 3).
// Entry frame = the SHORTEST strong frame; expiry = 1 candle of it; entry = live tick at detection.
// Every super signal is journaled under a system owner (userId 0) and settled on the real tick, so
// the SUPER tab shows its true win rate — the rule is the owner's, not a measured edge.
export const SUPER_MIN_FRAMES = 5, SUPER_MIN_FUSION = 3;
const SUPER_OWNER = 0;
export interface SuperSignal {
  tradeId: number; pair: string; label: string; direction: "HIGHER" | "LOWER";
  frames: { frame: string; score: number }[]; agree: number; total: number;
  entryFrame: string; strongest: number; entry: number; at: number; expiryAt: number; decimals: number;
  confNet: number; confluence: string;
}

// Telegram push: the Telegram bot registers a sink at startup; each new SUPER signal is sent to it.
// Once a sink is registered, the SUPER scanner runs CONTINUOUSLY (see the interval below) so signals
// keep reaching Telegram around the clock, with no tab open.
export type SuperSink = (msg: { signal: SuperSignal; text: string }) => void;
let superSink: SuperSink | null = null;
export function setSuperSink(fn: SuperSink | null): void {
  const wasActive = !!superSink; superSink = fn;
  if (fn && !wasActive) console.log("[SUPER] continuous Telegram scanner active — signals will be pushed 24/7");
}
function superTelegramText(s: SuperSignal): string {
  const dir = s.direction === "HIGHER" ? "🟢 صاعد (HIGHER)" : "🔴 هابط (LOWER)";
  const frames = s.frames.map(f => `${FRAME_LABEL_AR[f.frame] ?? f.frame} ${f.score > 0 ? "+" : ""}${f.score}`).join(" · ");
  const t = new Date(s.at).toLocaleTimeString("en-GB", { timeZone: "UTC", hour12: false });
  return [
    `🚀 <b>SUPER SIGNAL</b>`,
    `<b>${s.label}</b> — ${dir}`,
    `فريم الدخول: <b>${FRAME_LABEL_AR[s.entryFrame] ?? s.entryFrame}</b> · ادخل الآن · مدة شمعة واحدة`,
    `توافق: <b>${s.agree}/${s.total}</b> فريمات · اندماج أساسي <b>${s.strongest}/4</b> · تأكيد ${s.confNet > 0 ? "+" : ""}${s.confNet}/4`,
    s.confluence ? `تأكيد إضافي: ${s.confluence}` : "",
    `السعر: <code>${s.entry.toFixed(s.decimals)}</code> · ${t} UTC`,
    `الفريمات: ${frames}`,
  ].filter(Boolean).join("\n");
}
const FRAME_LABEL_AR: Record<string, string> = { "5s": "5ث", "10s": "10ث", "15s": "15ث", "30s": "30ث", "1m": "1د", "2m": "2د", "3m": "3د", "5m": "5د", "15m": "15د" };
const superRecent: SuperSignal[] = [];
const superCooldown = new Map<string, number>();
const superState = { lastRun: 0, running: false, viewersAt: 0, scannedPairs: 0, lastError: "" };

async function superScanPair(pair: string): Promise<SuperSignal | null> {
  const votes: { frame: string; score: number; sec: number }[] = [];
  const barsByFrame = new Map<string, Bar[]>();
  for (const frame of SUPER_FRAMES) {
    try {
      const bars = await frameBars(pair, frame);
      if (bars.length < 60) continue;
      barsByFrame.set(frame, bars);
      votes.push({ frame, score: fusionEngines(bars, BOT_FRAMES[frame]).score, sec: BOT_FRAMES[frame] });
    } catch { /* frame unavailable now */ }
  }
  if (votes.length !== SUPER_FRAMES.length) return null; // the denominator is exactly 8; missing frames cannot be silently dropped
  const up = votes.filter(v => v.score > 0), down = votes.filter(v => v.score < 0);
  const side = up.length >= SUPER_MIN_FRAMES ? up : down.length >= SUPER_MIN_FRAMES ? down : null;
  if (!side) return null;
  const strong = side.filter(v => Math.abs(v.score) >= SUPER_MIN_FUSION).sort((a, b) => a.sec - b.sec);
  if (!strong.length) return null;
  const symbol = BOT_PAIRS[pair];
  const tick = liveTick(symbol, 10_000);
  if (!tick) return null;
  const direction: "HIGHER" | "LOWER" = side === up ? "HIGHER" : "LOWER";
  const ef = strong[0];
  const entryAt = Date.now(), durationSec = ef.sec;
  const strongest = Math.max(...side.map(v => Math.abs(v.score)));
  // Confluence confirmation on the entry frame: require 3 of its 4 strategies to vote in the same direction.
  const efBars = barsByFrame.get(ef.frame) ?? [];
  const cf = efBars.length ? confluenceEngines(efBars, ef.sec) : { signals: [], net: 0 };
  const confAgree = cf.signals.filter(s => s.vote !== 0 && (s.vote > 0) === (direction === "HIGHER")).length;
  if (volRegime(efBars).flat || confAgree < 3) return null; // at least 3 of the 4 confirm; flat market blocks
  const confHits = cf.signals.filter(s => s.vote !== 0 && (s.vote > 0) === (direction === "HIGHER")).map(s => s.label);
  const confluence = confHits.join("، ");
  const R: BotReading[] = [
    { key: "s_frames", label: "توافق الفريمات", value: `${side.length}/${votes.length}: ${side.map(v => `${v.frame}(${v.score > 0 ? "+" : ""}${v.score})`).join(" ")}`, lean: direction === "HIGHER" ? 1 : -1 },
    { key: "f_score", label: "قوة الاندماج الأساسي", value: `${direction === "HIGHER" ? "+" : "-"}${Math.abs(ef.score)} من 4 — فريم الدخول ${ef.frame}`, lean: direction === "HIGHER" ? 1 : -1 },
    { key: "c_score", label: "تأكيد الاستراتيجيات", value: `${cf.net > 0 ? "+" : ""}${cf.net} من 4${confluence ? " — " + confluence : ""}`, lean: (Math.sign(cf.net) as -1 | 0 | 1) },
  ];
  const base: Omit<BotTrade, "id"> = {
    pair, frame: ef.frame, frameSec: ef.sec, durationSec, direction, confidence: Math.round(Math.min(85, 50 + side.length * 3 + strongest * 2)),
    entry: tick.price, entryAt, expiryAt: entryAt + durationSec * 1000, exitPrice: null, status: "open", approx: false,
    source: tick.source, provider: "super", reason: `SUPER: ${side.length} من ${votes.length} فريمات ${direction === "HIGHER" ? "صاعدة" : "هابطة"} + ${Math.abs(ef.score)}/4 اندماج على ${ef.frame}${confluence ? " + تأكيد: " + confluence : ""}`,
    readings: R, durationBy: "frame",
  };
  const id = await insertTrade(SUPER_OWNER, base);
  const sig: SuperSignal = {
    tradeId: id, pair, label: symbol, direction, frames: votes.map(v => ({ frame: v.frame, score: v.score })),
    agree: side.length, total: SUPER_FRAMES.length, entryFrame: ef.frame, strongest, entry: tick.price, at: entryAt,
    expiryAt: entryAt + durationSec * 1000, decimals: decimalsOf(pair), confNet: cf.net, confluence,
  };
  if (superSink) { try { superSink({ signal: sig, text: superTelegramText(sig) }); } catch (e: any) { console.warn("[SUPER] telegram push:", e?.message); } }
  return sig;
}

async function superScanOnce(): Promise<void> {
  if (superState.running) return;
  superState.running = true;
  try {
    startLiveFeed(); startQuotexFeed();
    const now = Date.now();
    const pairs = Object.keys(BOT_PAIRS).filter(p => pairOpen(p) && (superCooldown.get(p) ?? 0) <= now);
    superState.scannedPairs = pairs.length;
    for (let i = 0; i < pairs.length; i += 6) {
      const found = await Promise.all(pairs.slice(i, i + 6).map(p => superScanPair(p).catch(() => null)));
      for (const s of found) {
        if (!s) continue;
        superRecent.unshift(s);
        superCooldown.set(s.pair, s.expiryAt + 5_000);                // one live super trade per pair at a time
      }
    }
    superRecent.splice(40);
    superState.lastRun = Date.now(); superState.lastError = "";
  } catch (e: any) { superState.lastError = String(e?.message ?? e).slice(0, 120); }
  finally { superState.running = false; }
}

// Continuous SUPER scanner, every 20 s. It runs whenever the Telegram sink is active (so signals
// keep flowing to Telegram 24/7 with NO tab open) OR someone opened the SUPER tab in the last 10 min
// (for the in-app view when Telegram is not wired). superScanOnce respects the per-pair cooldown, so
// a pair fires at most once per signal — continuous, never spammy.
setInterval(() => { if (superSink || Date.now() - superState.viewersAt < 10 * 60_000) void superScanOnce(); }, 20_000).unref?.();

/** SUPER tab payload: live/recent super signals (no win/loss — the owner enters at their own time).
 *  `market` scopes the displayed list (live / otc / all); the background scanner always covers all. */
export async function superSignals(market: MarketFilter = "all"): Promise<{ signals: (SuperSignal & { expired: boolean })[]; telegram: boolean; state: typeof superState; rule: string; market: MarketFilter }> {
  const first = superState.viewersAt === 0 || Date.now() - superState.viewersAt > 10 * 60_000;
  superState.viewersAt = Date.now();
  if (first) void superScanOnce();
  const now = Date.now();
  const inMarket = (p: string) => (market === "otc" ? isOtc(p) : market === "live" ? !isOtc(p) : true);
  const signals = superRecent.filter(s => inMarket(s.pair)).slice(0, 25).map(s => ({ ...s, expired: now >= s.expiryAt }));
  return { signals, telegram: !!superSink, state: { ...superState }, market, rule: `${SUPER_MIN_FRAMES}/8 فريمات متفقة + ${SUPER_MIN_FUSION}/4 اندماج أساسي + 3/4 استراتيجيات تأكيد${superSink ? " → تلغرام" : ""}` };
}
