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

export const CALIB_TFS = ["1m", "5m", "15m", "30m", "1h"] as const;
export type CalibTf = typeof CALIB_TFS[number];
export const CALIB_HORIZONS = [1, 2, 3, 5] as const;
export const BREAK_EVEN = 1 / (1 + Number(process.env.HAYO_BINARY_PAYOUT ?? 0.83));
const MIN_TRADES = 300;
const TF_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000 };
const HTF_OF: Record<string, string> = { "1m": "15m", "5m": "1h", "15m": "4h", "30m": "4h", "1h": "1d" };
const HTF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
const DAYS: Record<string, number> = { "1m": 7, "5m": 30, "15m": 90, "30m": 150, "1h": 300 };

export interface TechCalib {
  tf: string; H: number; active: boolean; thr: number; model: LogitModel; at: number;
  oos: { trades: number; win: number; loss: number; wr: number; lo95: number; randomP: number; brier: number; brierBase: number;
    from: number; to: number; pairs: string[] };
  reasons: string[];                    // why it is (not) active
}

/** Wilson 95% lower bound of a proportion. */
export function wilsonLo(win: number, n: number): number {
  if (!n) return 0;
  const z = 1.96, p = win / n;
  return (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n);
}

// ── in-memory cache of stored calibrations ────────────────────────────
const cache = new Map<string, TechCalib | null>();
let loadedAt = 0;
const key = (tf: string, H: number) => `techCalib:${tf}:h${H}`;
export async function refreshCalibrations(force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < 10 * 60_000) return;
  loadedAt = Date.now();
  for (const tf of CALIB_TFS) for (const H of CALIB_HORIZONS) {
    try { cache.set(key(tf, H), (await loadBotSetting<TechCalib>(key(tf, H))) ?? null); } catch { /* keep */ }
  }
}
/** Active calibrations for a timeframe (sync; call refreshCalibrations() beforehand). */
export function activeCalibrations(tf: string): TechCalib[] {
  const out: TechCalib[] = [];
  for (const H of CALIB_HORIZONS) { const c = cache.get(key(tf, H)); if (c?.active) out.push(c); }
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
  if (!ms) throw new Error(`فريم غير مدعوم: ${tf}`);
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
  // chronological split per pair, H-bar embargo
  const train: { x: Float64Array; y: number }[] = [];
  const tests: { d: PairData; idx: number[] }[] = [];
  let tFrom = Infinity, tTo = 0;
  for (const d of data) {
    const cut = Math.floor(d.ok.length * 0.7), last = d.ok[cut - 1];
    for (const i of d.ok.slice(0, cut)) train.push({ x: d.X[i], y: up(d, i) ? 1 : 0 });
    const idx = d.ok.slice(cut).filter(i => i > last + H);
    tests.push({ d, idx });
    if (idx.length) { tFrom = Math.min(tFrom, d.bars[idx[0]].t); tTo = Math.max(tTo, d.bars[idx[idx.length - 1]].t); }
  }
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
  const reasons: string[] = [];
  if (trades < MIN_TRADES) reasons.push(`صفقات خارج العينة ${trades} < ${MIN_TRADES}`);
  if (lo95 <= BREAK_EVEN) reasons.push(`الحد الأدنى للثقة ${(lo95 * 100).toFixed(1)}% ≤ التعادل ${(BREAK_EVEN * 100).toFixed(1)}%`);
  if (rp >= 0.05) reasons.push(`لا يختلف عن العشوائي (p=${rp.toFixed(3)})`);
  if (!(brier / nb < base / nb)) reasons.push("Brier ليس أفضل من الأساس");
  const calib: TechCalib = {
    tf, H, active: reasons.length === 0, thr, model, at: Date.now(),
    oos: { trades, win, loss, wr, lo95, randomP: rp, brier: brier / nb, brierBase: base / nb, from: tFrom, to: tTo, pairs: data.map(d => d.code) },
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
    `خارج العينة (${d(c.oos.from)} → ${d(c.oos.to)}): ${c.oos.trades} صفقة، فوز ${(c.oos.wr * 100).toFixed(1)}% (الحد الأدنى 95%: ${(c.oos.lo95 * 100).toFixed(1)}%) | التعادل ${(BREAK_EVEN * 100).toFixed(1)}%`,
    `مقابل اتجاه عشوائي: p=${c.oos.randomP.toFixed(3)} | Brier ${c.oos.brier.toFixed(4)} مقابل ${c.oos.brierBase.toFixed(4)}`,
    `عتبة التداول (من التدريب فقط): ${(c.thr * 100).toFixed(0)}%`,
    c.active ? `✅ <b>مُفعَّل</b> — يُستخدم في القرار ويُعرض كاحتمال فوز مُقاس.` : `⛔ <b>غير مُفعَّل</b>: ${c.reasons.join("؛ ")}`,
  ].join("\n");
}
