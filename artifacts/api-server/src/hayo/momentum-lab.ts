/**
 * ════════════════════════════════════════════════════════════════════════
 *  TIME-SERIES MOMENTUM LAB (daily) — the one edge the data AND the research agree on
 * ════════════════════════════════════════════════════════════════════════
 * Claude Edge proved classic indicators have no directional edge on FX majors
 * intraday. The one regime that was positive in both the train and the unseen
 * test half was metals in aligned higher-frame trends. Time-series momentum
 * (Moskowitz–Ooi–Pedersen 2012, and every CTA/trend fund) is the most-documented
 * market edge over decades: assets that have been trending tend to keep trending
 * on the scale of weeks to months.
 *
 * This lab tests ONE pre-registered rule on DAILY bars — no parameter is tuned,
 * so there is nothing to overfit:
 *   • direction = +1 only if close > SMA(L) AND the L-day return > 0
 *                 −1 only if close < SMA(L) AND the L-day return < 0  (else flat)
 *   • enter at the next day's open; initial risk = STOP_ATR × ATR(14)
 *   • exit on a daily close back through SMA(L), or a STOP_ATR trailing stop
 *     (chandelier: from the best close since entry), or after MAX_HOLD days
 *   • result in R (1R = the initial risk); the retail spread is charged once
 * Walk-forward: the first 60% of each pair's trades is the "train" period and
 * the last 40% the unseen "test" — the RULE is identical in both, so this only
 * checks the edge is stable, it is not a fit. A pair is PROVEN when it is
 * positive in both halves and the test-half lower 95% bound (corrected for the
 * number of pairs) is above 0.
 *
 * L, STOP_ATR and MAX_HOLD are fixed constants below. They are NOT swept.
 */
import { fetchHistory } from "./recent-backtest";
import { atrSeries, type EvBar } from "./evidence";
import { fxSpread, rStats } from "./fx-sim";
import { loadBotSetting, saveBotSetting } from "./db";

const L = 100;                 // trend lookback in trading days (~5 months) — pre-registered, not tuned
const STOP_ATR = 3;            // initial & trailing stop distance in ATR(14)
const MAX_HOLD = 120;          // hard time cap in days
const MIN_TRADES = 15;         // a pair needs at least this many non-overlapping trades in the test half to be judged
const DAYS = 1100;             // ~3 years of daily history requested

export type MomStatus = "proven" | "promising" | "losing" | "thin";
export interface MomPair {
  pair: string; metal: boolean; n: number; nTest: number;
  meanTrain: number; meanTest: number; mean: number; loTestC: number;
  wr: number; pf: number; maxDD: number; total: number; status: MomStatus;
}
export interface MomRun {
  at: number; from: number; to: number; L: number; stopAtr: number;
  pairs: MomPair[]; pooled: { n: number; mean: number; lo: number; wr: number; pf: number; maxDD: number };
  metals: { n: number; mean: number }; fx: { n: number; mean: number };
  notes: string[];
}

interface Trade { tEntry: number; R: number }

function sma(c: number[], i: number, n: number): number {
  if (i + 1 < n) return NaN;
  let s = 0; for (let k = i - n + 1; k <= i; k++) s += c[k];
  return s / n;
}

/** Simulate the pre-registered TSM rule on one daily series; trades oldest first. */
function simMomentum(b: EvBar[], spread: number): Trade[] {
  const c = b.map(x => x.close), atr = atrSeries(b), out: Trade[] = [];
  let pos: 0 | 1 | -1 = 0, entry = 0, entryI = 0, risk = 0, best = 0;
  for (let i = L; i < b.length; i++) {
    const m = sma(c, i, L); if (!isFinite(m) || !(atr[i] > 0)) continue;
    const ret = c[i] - c[i - L];
    if (pos === 0) {
      const dir: 0 | 1 | -1 = c[i] > m && ret > 0 ? 1 : c[i] < m && ret < 0 ? -1 : 0;
      if (dir && i + 1 < b.length) { pos = dir; entry = b[i + 1].open; entryI = i + 1; risk = STOP_ATR * atr[i]; best = entry; }
      continue;
    }
    best = pos === 1 ? Math.max(best, c[i]) : Math.min(best, c[i]);
    const trail = best - pos * risk;                               // chandelier trailing stop
    const stopHit = pos === 1 ? b[i].low <= trail : b[i].high >= trail;
    const smaFlip = pos === 1 ? c[i] < m : c[i] > m;               // daily close back through the trend line
    const timeUp = i - entryI >= MAX_HOLD;
    if (stopHit || smaFlip || timeUp || i === b.length - 1) {
      const exit = stopHit ? trail : c[i];
      const R = (pos * (exit - entry) - spread) / risk;
      out.push({ tEntry: b[entryI].t, R });
      pos = 0;
    }
  }
  return out;
}

const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
function ddOf(rs: number[]): number { let eq = 0, peak = 0, dd = 0; for (const r of rs) { eq += r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); } return dd; }
function pfOf(rs: number[]): number { let gp = 0, gl = 0; for (const r of rs) { if (r > 0) gp += r; else gl -= r; } return gl > 0 ? gp / gl : gp > 0 ? 99 : 0; }

export async function runMomentumLab(opts: {
  pairs: { code: string; symbol: string }[]; days?: number;
  onProgress?: (m: string) => void | Promise<void>; shouldStop?: () => boolean;
  fetcher?: Parameters<typeof fetchHistory>[4]; now?: number; pauseMs?: number; save?: boolean;
}): Promise<MomRun> {
  const to = Math.floor((opts.now ?? Date.now()) / 864e5) * 864e5, from = to - (opts.days ?? DAYS) * 864e5;
  const notes: string[] = [];
  const perPair: { code: string; metal: boolean; train: number[]; test: number[]; all: Trade[] }[] = [];
  let tFrom = Infinity, tTo = 0;
  for (const [pi, p] of opts.pairs.entries()) {
    if (opts.shouldStop?.()) { notes.push("أوقف مبكراً"); break; }
    await opts.onProgress?.(`⏳ ${p.code} (${pi + 1}/${opts.pairs.length})…`);
    const b = await fetchHistory(p.symbol, "1d", from, to, opts.fetcher, opts.pauseMs ?? 250);
    if (b.length < L + 120) { notes.push(`${p.code}: تاريخ يومي غير كافٍ (${b.length})`); continue; }
    const sp = fxSpread(p.code, to) ?? 0;
    const trades = simMomentum(b, sp);
    if (trades.length < 8) { notes.push(`${p.code}: صفقات قليلة (${trades.length})`); continue; }
    const cut = trades[Math.floor(trades.length * 0.6)].tEntry;
    perPair.push({
      code: p.code, metal: p.code === "XAUUSD" || p.code === "XAGUSD",
      train: trades.filter(t => t.tEntry < cut).map(t => t.R),
      test: trades.filter(t => t.tEntry >= cut).map(t => t.R), all: trades,
    });
    tFrom = Math.min(tFrom, trades[0].tEntry); tTo = Math.max(tTo, trades[trades.length - 1].tEntry);
  }
  const judged = perPair.filter(p => p.test.length >= MIN_TRADES).length || 1;
  const alpha = 0.05 / judged;                                     // correction across the pairs judged
  const status = (tr: number[], te: number[]): MomStatus => {
    if (te.length < MIN_TRADES || tr.length < 8) return "thin";
    if (mean(te) < 0) return "losing";
    if (mean(tr) > 0 && rStats(te, alpha).lo > 0) return "proven";
    if (mean(tr) > 0) return "promising";
    return "losing";
  };
  const pairs: MomPair[] = perPair.map(p => {
    const all = p.all.map(t => t.R), st = rStats(all);
    return {
      pair: p.code, metal: p.metal, n: all.length, nTest: p.test.length,
      meanTrain: mean(p.train), meanTest: mean(p.test), mean: st.mean, loTestC: rStats(p.test, alpha).lo,
      wr: st.wr, pf: pfOf(all), maxDD: ddOf(all), total: st.mean * all.length, status: status(p.train, p.test),
    };
  }).sort((a, b) => b.mean - a.mean);
  const allR = perPair.flatMap(p => p.all.map(t => t.R));
  const metalsR = perPair.filter(p => p.metal).flatMap(p => p.all.map(t => t.R));
  const fxR = perPair.filter(p => !p.metal).flatMap(p => p.all.map(t => t.R));
  const ps = rStats(allR);
  const run: MomRun = {
    at: Date.now(), from: tFrom, to: tTo, L, stopAtr: STOP_ATR,
    pairs, notes,
    pooled: { n: allR.length, mean: ps.mean, lo: rStats(allR, alpha).lo, wr: ps.wr, pf: pfOf(allR), maxDD: ddOf(allR) },
    metals: { n: metalsR.length, mean: mean(metalsR) }, fx: { n: fxR.length, mean: mean(fxR) },
  };
  if (opts.save !== false) { await saveBotSetting("momentumLab", run); momCache = run; }
  return run;
}

let momCache: MomRun | null = null;
export async function refreshMomentum(): Promise<MomRun | null> {
  if (momCache) return momCache;
  try { momCache = (await loadBotSetting<MomRun>("momentumLab")) ?? null; } catch { /* keep */ }
  return momCache;
}

const ICON: Record<MomStatus, string> = { proven: "✅", promising: "🟡", losing: "⛔", thin: "⚪" };
const LBL: Record<MomStatus, string> = { proven: "مثبتة", promising: "واعدة", losing: "خاسرة", thin: "عينة صغيرة" };
const r2 = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}R`;

export function momentumReport(run: MomRun): string {
  const d = (t: number) => (isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 10) : "—");
  const L: string[] = [
    `📈 <b>مختبر الزخم اليومي (Time-Series Momentum)</b>`,
    `📅 ${d(run.from)} → ${d(run.to)} | قاعدة واحدة ثابتة: اتجاه متوسط ${run.L} يوم + عائد ${run.L} يوم، وقف ${run.stopAtr} ATR متحرك`,
    `<i>نمط موثّق أكاديمياً وتستخدمه صناديق تتبع الاتجاه. لا معامل مُحسَّن — لا شيء لنخدع به أنفسنا. النتيجة بالـR.</i>`,
    ``,
    `<b>الإجمالي (كل الأزواج):</b> ${run.pooled.n} صفقة | متوسط ${r2(run.pooled.mean)} (أدنى ${r2(run.pooled.lo)}) | فوز ${(run.pooled.wr * 100).toFixed(0)}% | معامل ربح ${run.pooled.pf.toFixed(2)} | أقصى تراجع ${run.pooled.maxDD.toFixed(1)}R`,
    `<b>المعادن:</b> ${run.metals.n} صفقة، متوسط ${r2(run.metals.mean)} | <b>العملات:</b> ${run.fx.n} صفقة، متوسط ${r2(run.fx.mean)}`,
    ``,
    `<b>حسب الزوج (مرتّبة):</b>`,
  ];
  for (const p of run.pairs)
    L.push(`${ICON[p.status]} ${p.metal ? "🥇 " : ""}<b>${p.pair}</b>: ${r2(p.mean)}/صفقة | فوز ${(p.wr * 100).toFixed(0)}% | PF ${p.pf.toFixed(2)} | DD ${p.maxDD.toFixed(1)}R | n=${p.n} (اختبار ${r2(p.meanTest)}، n=${p.nTest}) — ${LBL[p.status]}`);
  const proven = run.pairs.filter(p => p.status === "proven"), promising = run.pairs.filter(p => p.status === "promising");
  L.push(``);
  if (proven.length) L.push(`✅ <b>مثبتة خارج العينة:</b> ${proven.map(p => p.pair).join("، ")} — هذه أول أفضلية مُثبتة في منظومتك.`);
  else if (promising.length) L.push(`🟡 <b>واعدة:</b> ${promising.map(p => p.pair).join("، ")} — موجبة في التعلّم والاختبار، لكن العيّنة لا تكفي للإثبات القاطع. راقبها بحساب تجريبي.`);
  else L.push(`⛔ لم يُثبت الزخم اليومي أفضلية على هذه الأزواج في هذه الفترة. هذا جواب صادق: الأداة سليمة، لكن الفترة/الأزواج لم تعطِ أفضلية.`);
  if (run.notes.length) L.push(``, `<i>${run.notes.slice(0, 6).join("؛ ")}</i>`);
  L.push(``, `<i>"مثبتة" = موجبة في التعلّم والاختبار، والحد الأدنى للثقة 95% في الاختبار فوق الصفر بعد تصحيح عدد الأزواج. الزخم يربح بنسبة فوز أقل من 50% أحياناً، لكن عبر أرباح كبيرة قليلة — تراجعاته طويلة ومؤلمة. الأداء الماضي لا يضمن المستقبل.</i>`);
  return L.join("\n");
}

// ─── live daily momentum signal (metals only) ─────────────────────────
/** The assets where the lab showed the momentum edge. Metals only — FX lost. */
export const MOMENTUM_ASSETS = ["XAUUSD", "XAGUSD"] as const;

export interface MomSignal {
  dir: 1 | -1 | 0; freshEntry: boolean;
  entry: number; sma: number; atr: number; stopDist: number; stop: number;
  dayT: number;                         // open time of the latest CLOSED daily bar
}
/**
 * Evaluate the SAME pre-registered rule live on daily bars (newest last). A fresh
 * entry = the rule turned from flat/opposite into a side on the latest closed bar
 * (so the signal fires once, the day the trend flips). Entry is the current close;
 * stop is STOP_ATR × ATR away. Returns dir 0 when flat.
 */
export function momentumSignal(b: EvBar[]): MomSignal | null {
  if (b.length < L + 2) return null;
  const c = b.map(x => x.close), atr = atrSeries(b);
  const i = b.length - 1, m = sma(c, i, L);
  if (!isFinite(m) || !(atr[i] > 0)) return null;
  const sideAt = (k: number): 1 | -1 | 0 => {
    const mm = sma(c, k, L); if (!isFinite(mm)) return 0;
    const ret = c[k] - c[k - L];
    return c[k] > mm && ret > 0 ? 1 : c[k] < mm && ret < 0 ? -1 : 0;
  };
  const dir = sideAt(i), prev = sideAt(i - 1);
  const dist = STOP_ATR * atr[i];
  return {
    dir, freshEntry: dir !== 0 && dir !== prev, entry: c[i], sma: m, atr: atr[i],
    stopDist: dist, stop: c[i] - dir * dist, dayT: b[i].t,
  };
}
