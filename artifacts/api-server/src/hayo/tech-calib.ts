/**
 * Pooled calibration of the evidence model (council decision 20261201-1816):
 * one logistic model per TIMEFRAME × EXPIRY, fitted on all FX/metal pairs
 * together (single-pair cells are statistically too small: to show 58% vs the
 * 54.6% break-even needs ≈1,300 trades), judged ONLY out-of-sample, and
 * ACTIVATED only when it passes every gate:
 *   • ≥ MIN_TRADES non-overlapping out-of-sample trades,
 *   • the 95% lower bound of the win rate (Wilson) above break-even,
 *   • beats random directions on the same trades (p < 0.05),
 *   • Brier score below the base rate's.
 * The trading threshold is chosen on the TRAINING fold only, then frozen.
 * Until a model is active, the platform shows the evidence agreement and says
 * plainly that it is not a win rate.
 */
import { fetchHistory } from "./recent-backtest";
import { evidenceSeries, htfDirSeries, fitLogit, predictLogit, type LogitModel } from "./evidence";
import { loadBotSetting, saveBotSetting } from "./db";

// 1m is not calibrated: its features need two full FX days (2,880 one-minute
// bars) that the live window does not hold, so a 1m model could never be used.
export const CALIB_TFS = ["5m", "15m", "30m", "1h"] as const;
export type CalibTf = typeof CALIB_TFS[number];
export const CALIB_HORIZONS = [1, 2, 3, 5] as const;
export const BREAK_EVEN = 1 / (1 + Number(process.env.HAYO_BINARY_PAYOUT ?? 0.83));
const MIN_TRADES = 300;
/** An activation expires: markets change; re-run /calibrate_tech to renew it. */
export const CALIB_MAX_AGE_MS = 30 * 86_400_000;
const TF_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000 };
const HTF_OF: Record<string, string> = { "1m": "15m", "5m": "1h", "15m": "4h", "30m": "4h", "1h": "1d" };
const HTF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
const DAYS: Record<string, number> = { "1m": 7, "5m": 30, "15m": 90, "30m": 150, "1h": 300 };

export interface TechCalib {
  tf: string; H: number; active: boolean; thr: number; model: LogitModel; at: number;
  /** how many times this TF×H cell has been calibrated (multiple-testing correction) */
  attempts: number;
  oos: { trades: number; win: number; loss: number; wr: number; lo95: number; randomP: number; brier: number; brierBase: number;
    from: number; to: number; pairs: string[]; ev: number };
  reasons: string[];                    // why it is (not) active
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
const key = (tf: string, H: number) => `techCalib:${tf}:h${H}`;
let loading: Promise<void> | null = null;
export async function refreshCalibrations(force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < 10 * 60_000) return;
  if (loading) return loading;                       // concurrent callers share one load
  loading = (async () => {
    let ok = 0;
    for (const tf of CALIB_TFS) for (const H of CALIB_HORIZONS) {
      try { cache.set(key(tf, H), (await loadBotSetting<TechCalib>(key(tf, H))) ?? null); ok++; } catch { /* keep the old entry */ }
    }
    if (ok) loadedAt = Date.now();                   // a failed load is retried on the next call
  })().finally(() => { loading = null; });
  return loading;
}
/** Active, unexpired calibrations for a timeframe (sync; call refreshCalibrations() beforehand). */
export function activeCalibrations(tf: string): TechCalib[] {
  const out: TechCalib[] = [];
  for (const H of CALIB_HORIZONS) {
    const c = cache.get(key(tf, H));
    if (c?.active && Date.now() - c.at < CALIB_MAX_AGE_MS) out.push(c);
  }
  return out;
}
export function storedCalibration(tf: string, H: number): TechCalib | null { return cache.get(key(tf, H)) ?? null; }

function randomP(moves: number[], wins: number): number {
  if (moves.length < 20) return 1;
  let ge = 0;
  for (let k = 0; k < 1000; k++) { let w = 0; for (const m of moves) if ((Math.random() < 0.5 ? 1 : -1) === m) w++; if (w >= wins) ge++; }
  return ge / 1000;
}

type Bar = Awaited<ReturnType<typeof fetchHistory>>[number];
interface PairData { code: string; bars: Bar[]; X: Float64Array[]; ok: number[] }

/**
 * Fit + judge one TF × H pooled model. `pairs` = FX/metal pairs (symbol in the
 * TwelveData convention). Stores the result (active or not) and returns it.
 */
export async function runCalibration(opts: {
  tf: string; H: number; pairs: { code: string; symbol: string }[];
  onProgress?: (m: string) => void | Promise<void>; shouldStop?: () => boolean;
  /** test hooks */ fetcher?: Parameters<typeof fetchHistory>[4]; now?: number; pauseMs?: number; save?: boolean;
}): Promise<TechCalib> {
  const { tf, H } = opts;
  const ms = TF_MS[tf];
  if (!ms || !(CALIB_TFS as readonly string[]).includes(tf)) throw new Error(`فريم غير مدعوم للمعايرة: ${tf} (المدعوم: ${CALIB_TFS.join(" ")})`);
  const to = Math.floor((opts.now ?? Date.now()) / ms) * ms, from = to - DAYS[tf] * 86_400_000;
  const data: PairData[] = [];
  for (const [k, p] of opts.pairs.entries()) {
    if (opts.shouldStop?.()) break;
    await opts.onProgress?.(`⏳ تحميل ${p.code} (${k + 1}/${opts.pairs.length})…`);
    const bars = await fetchHistory(p.symbol, tf, from, to, opts.fetcher, opts.pauseMs ?? 250);
    if (bars.length < 600) continue;
    const hTf = HTF_OF[tf];
    const hBars = await fetchHistory(p.symbol, hTf, bars[0].t - 80 * HTF_MS[hTf], to, opts.fetcher, opts.pauseMs ?? 250);
    const htf = hBars.length > 60 ? htfDirSeries(bars, ms, hBars, HTF_MS[hTf]) : new Array(bars.length).fill(0);
    const { X, warm } = evidenceSeries(bars, htf);
    const ok: number[] = [];
    for (let i = warm; i + H < bars.length; i++) {
      if (X[i].some(v => !isFinite(v))) continue;
      if (bars[i + H].t - bars[i + 1].t > (H + 5) * ms) continue;          // expiry spans a market gap
      if (bars[i + H].close === bars[i + 1].open) continue;                // tie → refunded, not a label
      ok.push(i);
    }
    if (ok.length >= 300) data.push({ code: p.code, bars, X, ok });
  }
  if (data.length < 3) throw new Error("بيانات تاريخية غير كافية (أقل من 3 أزواج صالحة)");
  await opts.onProgress?.("⏳ تدريب النموذج المجمّع (70% الأولى من كل زوج)…");
  const up = (d: PairData, i: number) => d.bars[i + H].close > d.bars[i + 1].open;
  // ONE chronological cut for all pairs (70% of the pooled timeline), then an
  // embargo of H bars — so no pair's training labels overlap another pair's
  // test period (correlated pairs would otherwise leak the future).
  const allT = data.flatMap(d => d.ok.map(i => d.bars[i].t)).sort((a, b) => a - b);
  const cutT = allT[Math.floor(allT.length * 0.7)];
  const train: { x: Float64Array; y: number }[] = [];
  const tests: { d: PairData; idx: number[] }[] = [];
  let tFrom = Infinity, tTo = 0;
  for (const d of data) {
    for (const i of d.ok) if (d.bars[i + H].t < cutT) train.push({ x: d.X[i], y: up(d, i) ? 1 : 0 });
    const idx = d.ok.filter(i => d.bars[i].t >= cutT + (H + 1) * ms);
    tests.push({ d, idx });
    if (idx.length) { tFrom = Math.min(tFrom, d.bars[idx[0]].t); tTo = Math.max(tTo, d.bars[idx[idx.length - 1]].t); }
  }
  if (train.length < 1000) throw new Error("بيانات التدريب غير كافية");
  const model = fitLogit(train.map(r => r.x), train.map(r => r.y), 1.0, 500, 0.2);
  // threshold chosen on TRAIN only: best expected value per trade with ≥ 5% of bars traded
  const payout = 1 / BREAK_EVEN - 1;
  const trainP = train.map(r => predictLogit(model, r.x));
  let thr = 0.55, bestEv = -Infinity;
  for (const t of [0.52, 0.53, 0.54, 0.55, 0.56, 0.57, 0.58, 0.6, 0.62]) {
    let w = 0, n = 0;
    trainP.forEach((p, k) => { const d = p >= t ? 1 : p <= 1 - t ? 0 : -1; if (d < 0) return; n++; if (d === train[k].y) w++; });
    if (n < train.length * 0.05) continue;
    const ev = (w * payout - (n - w)) / n;
    if (ev > bestEv) { bestEv = ev; thr = t; }
  }
  // out-of-sample: non-overlapping trades per pair at the frozen threshold
  let win = 0, loss = 0, brier = 0, base = 0, nb = 0;
  const moves: number[] = [];
  const pUp = train.reduce((a, r) => a + r.y, 0) / train.length;
  for (const { d, idx } of tests) {
    let busy = -1;
    for (const i of idx) {
      const p = predictLogit(model, d.X[i]), y = up(d, i) ? 1 : 0;
      brier += (p - y) ** 2; base += (pUp - y) ** 2; nb++;
      if (i <= busy) continue;
      const dir = p >= thr ? 1 : p <= 1 - thr ? -1 : 0;
      if (!dir) continue;
      busy = i + H;
      const won = (dir === 1) === (y === 1);
      if (won) win++; else loss++;
      moves.push(y ? 1 : -1);
    }
  }
  const trades = win + loss, wr = trades ? win / trades : 0, lo95 = wilsonLo(win, trades);
  const rp = randomP(moves, win);
  // Multiple-testing correction across ALL cells: every calibration run in the
  // last 30 days (any TF × expiry) is another try at a lucky result, so both the
  // random-direction p and the win-rate lower bound use alpha = 0.05 / runs.
  // If the run log cannot be read, assume many runs (conservative).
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
  const lo95c = wilsonLo(win, trades, alpha);
  const ev = wr * payout - (1 - wr);                 // expected stakes per trade at the measured win rate
  const reasons: string[] = [];
  if (trades < MIN_TRADES) reasons.push(`صفقات خارج العينة ${trades} < ${MIN_TRADES}`);
  if (lo95c <= BREAK_EVEN) reasons.push(`الحد الأدنى للثقة (بعد تصحيح ${attempts} محاولة) ${(lo95c * 100).toFixed(1)}% ≤ التعادل ${(BREAK_EVEN * 100).toFixed(1)}%`);
  if (rp >= alpha) reasons.push(`لا يختلف بما يكفي عن العشوائي (p=${rp.toFixed(3)} ≥ ${alpha.toFixed(3)} بعد تصحيح ${attempts} محاولة)`);
  if (!(brier / nb < base / nb)) reasons.push("Brier ليس أفضل من الأساس");
  if (!(trades > 0)) reasons.push("لا صفقات");
  const calib: TechCalib = {
    tf, H, active: reasons.length === 0, thr, model, at: Date.now(), attempts,
    oos: { trades, win, loss, wr, lo95, randomP: rp, brier: brier / nb, brierBase: base / nb, from: tFrom, to: tTo, pairs: data.map(d => d.code), ev },
    reasons,
  };
  if (opts.save !== false) { await saveBotSetting(key(tf, H), calib); cache.set(key(tf, H), calib); }
  return calib;
}

/** Probability that price is higher after H bars, from an active calibration. */
export function calibratedProb(c: TechCalib, x: ArrayLike<number>): number { return predictLogit(c.model, x); }

export function calibReport(c: TechCalib): string {
  const d = (t: number) => (isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 10) : "—");
  return [
    `🎯 <b>معايرة نموذج الأدلة — ${c.tf} — مدة ${c.H} شمعة</b>`,
    `أزواج: ${c.oos.pairs.join("، ")}`,
    `خارج العينة (${d(c.oos.from)} → ${d(c.oos.to)}): ${c.oos.trades} صفقة، فوز ${(c.oos.wr * 100).toFixed(1)}% (الحد الأدنى 95%: ${(c.oos.lo95 * 100).toFixed(1)}%؛ بعد تصحيح ${c.attempts} محاولة: ${(wilsonLo(c.oos.win, c.oos.trades, 0.05 / Math.max(1, c.attempts)) * 100).toFixed(1)}%) | التعادل ${(BREAK_EVEN * 100).toFixed(1)}%`,
    `مقابل اتجاه عشوائي: p=${c.oos.randomP.toFixed(3)} (تصحيح لـ ${c.attempts} محاولة معايرة خلال 30 يوماً) | Brier ${c.oos.brier.toFixed(4)} مقابل ${c.oos.brierBase.toFixed(4)}`,
    c.oos.trades ? `القيمة المتوقعة لكل صفقة: ${c.oos.ev >= 0 ? "+" : ""}${(c.oos.ev * 100).toFixed(1)}% من المبلغ المستثمر` : `القيمة المتوقعة: — (لا صفقات)`,
    `عتبة التداول (من التدريب فقط): ${(c.thr * 100).toFixed(0)}%`,
    c.active ? `✅ <b>مُفعَّل لمدة 30 يوماً</b> — يُستخدم في القرار ويُعرض بنتيجته المقاسة. أعد المعايرة شهرياً.` : `⛔ <b>غير مُفعَّل</b>: ${c.reasons.join("؛ ")}`,
  ].join("\n");
}
