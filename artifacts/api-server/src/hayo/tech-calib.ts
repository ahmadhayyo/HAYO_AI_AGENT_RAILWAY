/**
 * FOREX calibration of the evidence model (council decision 20261201-1816,
 * re-oriented to spot FX on the owner's instruction: the technical analysis is
 * used for forex, not binary options).
 *
 * One cell = TIMEFRAME × STOP/TARGET profile (fx-sim.ts). Per cell, two
 * logistic models (long / short) are fitted on ALL FX/metal pairs together,
 * each predicting "this trade reaches its target before its stop" after
 * spread. A trade is taken on the side with the higher expected R when it
 * clears a threshold chosen on the TRAINING fold only.
 *
 * Judged ONLY out-of-sample (one time cut for all pairs; train trades must be
 * closed before the cut), with non-overlapping trades, and ACTIVATED only if:
 *   • ≥ MIN_TRADES trades,
 *   • the lower confidence bound of the mean R per trade is above 0 after spread
 *     (alpha corrected for every calibration run in the last 30 days),
 *   • better than random long/short on the same entries (p < corrected alpha),
 *   • the models' Brier score beats the base rate.
 * Until then the platform shows rule agreement and says it is not measured.
 */
import { fetchHistory } from "./recent-backtest";
import { evidenceSeries, htfDirSeries, fitLogit, predictLogit, atrSeries, type LogitModel } from "./evidence";
import { loadBotSetting, saveBotSetting } from "./db";
import { FX_PROFILES, fxProfile, fxSpread, simFx, rStats, randomDirP, fmtR, type FxProfile, type RStats } from "./fx-sim";

// 1m is not calibrated (its features need two full FX days the live window does
// not hold; and the spread is most of a 1m ATR).
export const CALIB_TFS = ["5m", "15m", "30m", "1h", "4h"] as const;
export type CalibTf = typeof CALIB_TFS[number];
export const CALIB_PROFILES = FX_PROFILES.map(p => p.id);
const MIN_TRADES = 300;
/** An activation expires: markets change; re-run /calibrate_tech to renew it. */
export const CALIB_MAX_AGE_MS = 30 * 86_400_000;
const TF_MS: Record<string, number> = { "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000 };
const HTF_OF: Record<string, string> = { "5m": "1h", "15m": "4h", "30m": "4h", "1h": "1d", "4h": "1d" };
const HTF_MS: Record<string, number> = { "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
const DAYS: Record<string, number> = { "5m": 45, "15m": 120, "30m": 200, "1h": 400, "4h": 1200 };

export interface FxOos {
  trades: number; win: number; wr: number; meanR: number; sdR: number; loR: number; loRc: number; pf: number; maxDD: number;
  randomP: number; brier: number; brierBase: number; from: number; to: number; pairs: string[];
  byPair: Record<string, { n: number; meanR: number }>;
  /** a training threshold with enough trades existed; its training mean R; the always-trade training mean R */
  edgeFound?: boolean; trainBestR?: number | null; trainAllR?: number;
  /** out-of-sample: the model's preferred side on every bar, no threshold (context only, never activates) */
  diag?: { trades: number; wr: number; meanR: number; loR: number; pf: number; maxDD: number; randomP: number };
}
export interface TechCalib {
  tf: string; profile: string; sl: number; tp: number; maxBars: number;
  active: boolean; edge: number; long: LogitModel; short: LogitModel; at: number;
  /** calibration runs in the last 30 days (multiple-testing correction) */
  attempts: number;
  oos: FxOos;
  reasons: string[];
}

/** Inverse standard normal CDF (Acklam's rational approximation, |error| < 1.2e-9). */
function normInv(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) return -normInv(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
/** Wilson lower bound of a proportion at two-sided level 1−alpha (default 95%). */
export function wilsonLo(win: number, n: number, alpha = 0.05): number {
  if (!n) return 0;
  const z = normInv(1 - alpha / 2), p = win / n;
  return (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n);
}

// ── in-memory cache of stored calibrations ────────────────────────────
const cache = new Map<string, TechCalib | null>();
let loadedAt = 0;
const key = (tf: string, profile: string) => `techFx:${tf}:${profile}`;
let loading: Promise<void> | null = null;
export async function refreshCalibrations(force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < 10 * 60_000) return;
  if (loading) return loading;                       // concurrent callers share one load
  loading = (async () => {
    let ok = 0;
    for (const tf of CALIB_TFS) for (const p of CALIB_PROFILES) {
      try { cache.set(key(tf, p), (await loadBotSetting<TechCalib>(key(tf, p))) ?? null); ok++; } catch { /* keep the old entry */ }
    }
    if (ok) loadedAt = Date.now();                   // a failed load is retried on the next call
  })().finally(() => { loading = null; });
  return loading;
}
/** Active, unexpired calibrations for a timeframe (sync; call refreshCalibrations() beforehand). */
export function activeCalibrations(tf: string): TechCalib[] {
  const out: TechCalib[] = [];
  for (const p of CALIB_PROFILES) {
    const c = cache.get(key(tf, p));
    if (c?.active && Date.now() - c.at < CALIB_MAX_AGE_MS) out.push(c);
  }
  return out;
}
export function storedCalibration(tf: string, profile: string): TechCalib | null { return cache.get(key(tf, profile)) ?? null; }

type Bar = Awaited<ReturnType<typeof fetchHistory>>[number];
/** One candidate entry: features + both simulated outcomes. */
interface Row { i: number; t: number; x: Float64Array; rL: number; rS: number; exitT: number }
interface PairData { code: string; rows: Row[] }

/** Expected R of a side from its predicted target-first probability (stop = −1R, target = +tp/sl). */
export const evOf = (p: number, prof: { sl: number; tp: number }) => p * (prof.tp / prof.sl) - (1 - p);
/** The side and expected R the calibrated models give for feature vector x. */
export function calibratedSide(c: TechCalib, x: ArrayLike<number>): { dir: "BUY" | "SELL" | "HOLD"; pL: number; pS: number; ev: number } {
  const pL = predictLogit(c.long, x), pS = predictLogit(c.short, x);
  const eL = evOf(pL, c), eS = evOf(pS, c);
  const ev = Math.max(eL, eS);
  return { dir: ev >= c.edge ? (eL >= eS ? "BUY" : "SELL") : "HOLD", pL, pS, ev };
}

/**
 * Fit + judge one TF × profile pooled forex model. `pairs` = FX/metal pairs
 * (code = platform code for the spread table, symbol = TwelveData convention).
 */
export async function runCalibration(opts: {
  tf: string; profile?: string; pairs: { code: string; symbol: string }[];
  onProgress?: (m: string) => void | Promise<void>; shouldStop?: () => boolean;
  /** test hooks */ fetcher?: Parameters<typeof fetchHistory>[4]; now?: number; pauseMs?: number; save?: boolean; days?: number;
}): Promise<TechCalib> {
  const { tf } = opts;
  const prof: FxProfile | null = fxProfile(opts.profile ?? FX_PROFILES[0].id);
  const ms = TF_MS[tf];
  if (!ms || !(CALIB_TFS as readonly string[]).includes(tf)) throw new Error(`فريم غير مدعوم للمعايرة: ${tf} (المدعوم: ${CALIB_TFS.join(" ")})`);
  if (!prof) throw new Error(`نسبة وقف/هدف غير مدعومة: ${opts.profile} (المدعوم: ${CALIB_PROFILES.join(" ")})`);
  const to = Math.floor((opts.now ?? Date.now()) / ms) * ms, from = to - (opts.days ?? DAYS[tf]) * 86_400_000;
  const data: PairData[] = [];
  for (const [k, p] of opts.pairs.entries()) {
    if (opts.shouldStop?.()) break;
    await opts.onProgress?.(`⏳ تحميل ${p.code} (${k + 1}/${opts.pairs.length})…`);
    const bars: Bar[] = await fetchHistory(p.symbol, tf, from, to, opts.fetcher, opts.pauseMs ?? 250);
    if (bars.length < 600) continue;
    const hTf = HTF_OF[tf];
    const hBars = await fetchHistory(p.symbol, hTf, bars[0].t - 80 * HTF_MS[hTf], to, opts.fetcher, opts.pauseMs ?? 250);
    const htf = hBars.length > 60 ? htfDirSeries(bars, ms, hBars, HTF_MS[hTf]) : new Array(bars.length).fill(0);
    const { X, warm } = evidenceSeries(bars, htf);
    const atr = atrSeries(bars);
    const rows: Row[] = [];
    for (let i = warm; i + 1 < bars.length; i++) {
      if (X[i].some(v => !isFinite(v)) || !(atr[i] > 0)) continue;
      const sp = fxSpread(p.code, bars[i + 1].t);
      if (sp === null) break;
      const L = simFx(bars, i, 1, atr[i], prof, sp), S = simFx(bars, i, -1, atr[i], prof, sp);
      if (!L || !S) continue;
      rows.push({ i, t: bars[i].t, x: X[i], rL: L.R, rS: S.R, exitT: bars[Math.max(L.exit, S.exit)].t });
    }
    if (rows.length >= 300) data.push({ code: p.code, rows });
  }
  if (data.length < 3) throw new Error("بيانات تاريخية غير كافية (أقل من 3 أزواج صالحة)");
  await opts.onProgress?.("⏳ تدريب نموذجي الشراء والبيع (70% الأولى زمنياً من كل الأزواج)…");
  // ONE chronological cut for all pairs; a training trade must be CLOSED before
  // the cut, so no label overlaps the test period of any (correlated) pair.
  const allT = data.flatMap(d => d.rows.map(r => r.t)).sort((a, b) => a - b);
  const cutT = allT[Math.floor(allT.length * 0.7)];
  const train = data.flatMap(d => d.rows.filter(r => r.exitT < cutT));
  if (train.length < 1000) throw new Error("بيانات التدريب غير كافية");
  const long = fitLogit(train.map(r => r.x), train.map(r => (r.rL > 0 ? 1 : 0)), 1.0, 500, 0.2);
  const short = fitLogit(train.map(r => r.x), train.map(r => (r.rS > 0 ? 1 : 0)), 1.0, 500, 0.2);
  const side = (x: Float64Array) => {
    const pL = predictLogit(long, x), pS = predictLogit(short, x), eL = evOf(pL, prof), eS = evOf(pS, prof);
    return { pL, pS, ev: Math.max(eL, eS), dir: eL >= eS ? 1 : -1 };
  };
  // entry threshold on expected R — chosen on TRAIN only (best realised mean R, ≥ 3% of bars traded)
  const trainSide = train.map(r => side(r.x));
  let edge = 0.1, best = -Infinity, edgeFound = false;
  for (const e of [0, 0.03, 0.05, 0.08, 0.1, 0.15, 0.2, 0.3]) {
    let s = 0, n = 0;
    trainSide.forEach((q, k) => { if (q.ev < e) return; n++; s += q.dir === 1 ? train[k].rL : train[k].rS; });
    if (n < train.length * 0.03) continue;
    if (s / n > best) { best = s / n; edge = e; edgeFound = true; }
  }
  // the model's best side on EVERY training bar (no threshold) — reported for context
  const trainAllR = trainSide.reduce((a, q, k) => a + (q.dir === 1 ? train[k].rL : train[k].rS), 0) / train.length;
  // out-of-sample: non-overlapping trades per pair, merged chronologically
  const trades: { t: number; R: number; ls: [number, number]; code: string }[] = [];
  // diagnostic: the model's preferred side on every bar (non-overlapping), no threshold —
  // shows what the model is worth when the threshold lets (almost) nothing through
  const diag: { t: number; R: number; ls: [number, number] }[] = [];
  let brier = 0, base = 0, nb = 0, tFrom = Infinity, tTo = 0;
  const baseL = train.filter(r => r.rL > 0).length / train.length, baseS = train.filter(r => r.rS > 0).length / train.length;
  for (const d of data) {
    let busyT = -Infinity, busyD = -Infinity;
    for (const r of d.rows) {
      if (r.t < cutT) continue;
      const q = side(r.x);
      const yL = r.rL > 0 ? 1 : 0, yS = r.rS > 0 ? 1 : 0;
      brier += (q.pL - yL) ** 2 + (q.pS - yS) ** 2; base += (baseL - yL) ** 2 + (baseS - yS) ** 2; nb += 2;
      if (r.t > busyD) { busyD = r.exitT; diag.push({ t: r.t, R: q.dir === 1 ? r.rL : r.rS, ls: [r.rL, r.rS] }); }
      if (r.t <= busyT || q.ev < edge) continue;
      busyT = r.exitT;
      trades.push({ t: r.t, R: q.dir === 1 ? r.rL : r.rS, ls: [r.rL, r.rS], code: d.code });
      tFrom = Math.min(tFrom, r.t); tTo = Math.max(tTo, r.t);
    }
  }
  trades.sort((a, b) => a.t - b.t);
  diag.sort((a, b) => a.t - b.t);
  // Multiple-testing correction across ALL cells: every calibration run in the
  // last 30 days is another try at a lucky result → alpha = 0.05 / runs.
  let attempts = 20;
  if (opts.save !== false) {
    try {
      const log = ((await loadBotSetting<number[]>("techCalibRuns")) ?? []).filter(t => Date.now() - t < CALIB_MAX_AGE_MS);
      log.push(Date.now());
      await saveBotSetting("techCalibRuns", log);
      attempts = log.length;
    } catch { /* keep the conservative default */ }
  } else attempts = 1;
  const alpha = 0.05 / attempts;
  const rs = trades.map(t => t.R);
  const st: RStats = rStats(rs), stc = rStats(rs, alpha);
  const mean = st.mean;
  const rp = randomDirP(trades.map(t => t.ls), mean) ?? 1;
  const ds = rStats(diag.map(t => t.R));
  const diagOut = { trades: ds.n, wr: ds.wr, meanR: ds.mean, loR: ds.lo, pf: ds.pf, maxDD: ds.maxDD, randomP: randomDirP(diag.map(t => t.ls), ds.mean) ?? 1 };
  const byPair: Record<string, { n: number; meanR: number }> = {};
  for (const t of trades) { const b = (byPair[t.code] ??= { n: 0, meanR: 0 }); b.meanR = (b.meanR * b.n + t.R) / (b.n + 1); b.n++; }
  const reasons: string[] = [];
  if (!edgeFound || best <= 0) reasons.push(!edgeFound
    ? `لا توجد عتبة دخول في التدريب يتجاوز عندها العائد المتوقع الصفر على ≥3% من الشموع — النموذج لا يرى صفقات مربحة بعد السبريد`
    : `أفضل عتبة في التدريب نفسه عائدها ${fmtR(best)} ≤ 0 — لا ربح حتى داخل العينة`);
  if (st.n < MIN_TRADES) reasons.push(`صفقات خارج العينة ${st.n} < ${MIN_TRADES}`);
  if (!(stc.lo > 0)) reasons.push(`الحد الأدنى لمتوسط العائد (بعد تصحيح ${attempts} محاولة) ${fmtR(stc.lo)} ≤ 0 بعد السبريد`);
  if (rp >= alpha) reasons.push(`لا يختلف بما يكفي عن اختيار شراء/بيع عشوائي (p=${rp.toFixed(3)} ≥ ${alpha.toFixed(3)})`);
  if (!(nb && brier / nb < base / nb)) reasons.push("Brier ليس أفضل من الأساس");
  const calib: TechCalib = {
    tf, profile: prof.id, sl: prof.sl, tp: prof.tp, maxBars: prof.maxBars,
    active: reasons.length === 0, edge, long, short, at: Date.now(), attempts,
    oos: { trades: st.n, win: st.win, wr: st.wr, meanR: st.mean, sdR: st.sd, loR: st.lo, loRc: stc.lo, pf: st.pf, maxDD: st.maxDD,
      randomP: rp, edgeFound, trainBestR: isFinite(best) ? best : null, trainAllR, diag: diagOut, brier: nb ? brier / nb : 1, brierBase: nb ? base / nb : 1, from: tFrom, to: tTo, pairs: data.map(d => d.code), byPair },
    reasons,
  };
  if (opts.save !== false) { await saveBotSetting(key(tf, prof.id), calib); cache.set(key(tf, prof.id), calib); }
  return calib;
}

export function calibReport(c: TechCalib): string {
  const d = (t: number) => (isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 10) : "—");
  const o = c.oos;
  const pairs = Object.entries(o.byPair).sort((a, b) => b[1].n - a[1].n).map(([k, v]) => `${k} ${fmtR(v.meanR)} (${v.n})`).join("، ");
  return [
    `🎯 <b>معايرة فوركس — ${c.tf} — وقف ${c.sl} ATR / هدف ${c.tp} ATR (مهلة ${c.maxBars} شمعة)</b>`,
    `<i>الدخول عند افتتاح الشمعة التالية، شامل السبريد، لمس الوقف والهدف في نفس الشمعة = خسارة.</i>`,
    `خارج العينة (${d(o.from)} → ${d(o.to)}): ${o.trades} صفقة`,
    `• متوسط العائد: <b>${fmtR(o.meanR)}</b> لكل صفقة (الحد الأدنى 95%: ${fmtR(o.loR)}؛ بعد تصحيح ${c.attempts} محاولة: ${fmtR(o.loRc)})`,
    `• نسبة الفوز ${(o.wr * 100).toFixed(1)}% | معامل الربح ${isFinite(o.pf) ? o.pf.toFixed(2) : "∞"} | أقصى تراجع ${o.maxDD.toFixed(1)}R | المجموع ${fmtR(o.meanR * o.trades, 1)}`,
    `• مقابل شراء/بيع عشوائي على نفس الصفقات: p=${o.randomP.toFixed(3)} | Brier ${o.brier.toFixed(4)} مقابل ${o.brierBase.toFixed(4)}`,
    pairs ? `• حسب الزوج: ${pairs}` : "",
    o.edgeFound === false
      ? `عتبة الدخول: <b>لا توجد عتبة مربحة في التدريب</b> (لم يتوقع النموذج عائداً موجباً على 3% من الشموع على الأقل) — لذلك صفقات العتبة ${o.trades}`
      : `عتبة الدخول (من التدريب فقط): عائد متوقع ≥ ${fmtR(c.edge)}${o.trainBestR != null ? ` (عائدها في التدريب ${fmtR(o.trainBestR)})` : ""}`,
    o.diag ? `🔍 <b>للتشخيص فقط</b> — لو دخل النموذج كل شمعة بجانبه المفضّل (بلا عتبة، خارج العينة): ${o.diag.trades ? `متوسط ${fmtR(o.diag.meanR)} (الحد الأدنى ${fmtR(o.diag.loR)}) | فوز ${(o.diag.wr * 100).toFixed(1)}% | PF ${isFinite(o.diag.pf) ? o.diag.pf.toFixed(2) : "∞"} | DD ${o.diag.maxDD.toFixed(1)}R | n=${o.diag.trades} | مقابل العشوائي p=${o.diag.randomP.toFixed(3)}` : "لا صفقات"}${o.trainAllR !== undefined ? ` | في التدريب ${fmtR(o.trainAllR)}` : ""}` : "",
    c.active ? `✅ <b>مُفعَّل لمدة 30 يوماً</b> — يُستخدم في القرار ويُعرض بنتيجته المقاسة. أعد المعايرة شهرياً.` : `⛔ <b>غير مُفعَّل</b>: ${c.reasons.join("؛ ")}`,
  ].filter(Boolean).join("\n");
}
