/**
 * TECHNICAL-ANALYSIS REPLAY (/backtest_tech) — measures, on real history, what
 * the unified technical verdict and the new evidence model are worth for a
 * binary trade of H candles, before any of it is trusted live.
 *
 *  • Data: Dukascopy closed bars (paged backwards), the bot's own feed.
 *  • No lookahead: at bar i the verdict sees exactly the live window
 *    (the last `window` CLOSED bars) through the same code the bot runs
 *    (analyzeWindow → technicalVerdict); the higher timeframe is taken from HTF
 *    bars closed by then; the session filter uses the bar's own time.
 *  • Trade: entry = next bar's open, exit = close H bars later; tie refunded;
 *    one open trade at a time; payout 0.83 (break-even 54.6%).
 *  • Controls: the same trades with random directions (1000 draws → p-value),
 *    and "always with the SMA200 side".
 *  • Evidence model: logistic regression on evidence.ts features, fitted on the
 *    first 70% of the period and judged ONLY on the last 30% (with an H-bar gap).
 * Not replayed: news, AI, spread/slippage of the broker.
 */
import { fetchHistory, type Tally, winRate, margin95, netStakes, BINARY_PAYOUT_BT } from "./recent-backtest";
import { analyzeWindow } from "./market-analysis";
import { technicalVerdict, DEFAULT_MIN_AGREEMENT } from "./tech-verdict";
import { evidenceSeries, htfDirSeries, fitLogit, predictLogit, EVIDENCE_NAMES, type LogitModel } from "./evidence";

const TF_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000 };
export const TECH_HTF: Record<string, string> = { "1m": "15m", "5m": "1h", "15m": "4h", "30m": "4h", "1h": "1d" };
const HTF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
export const TECH_DEFAULT_DAYS: Record<string, number> = { "1m": 7, "5m": 30, "15m": 90, "30m": 150, "1h": 300 };
const MAX_TEST_BARS = 12_000;

const tally = (): Tally => ({ n: 0, win: 0, loss: 0, tie: 0 });
const add = (t: Tally, r: "win" | "loss" | "tie") => { t.n++; t[r]++; };
const yieldNow = () => new Promise<void>(r => setImmediate(r));
const session = (h: number) => h < 7 ? "آسيا" : h < 12 ? "لندن" : h < 16 ? "تداخل لندن/نيويورك" : h < 21 ? "نيويورك" : "بعد الإغلاق";

export interface TechBacktestResult {
  pair: string; tf: string; H: number; from: number; to: number; bars: number; minAgreement: number;
  verdict: { total: Tally; byRegime: Record<string, Tally>; bySession: Record<string, Tally>; byAgree: Record<string, Tally>;
    randomP: number | null; trendControl: Tally; leanNoGates: Tally };
  gateBlocked: Record<string, Tally>;
  strategies: Record<string, { name: string; t: Tally }>;
  evidence: { trainN: number; testN: number; brier: number; brierBase: number;
    byThreshold: { thr: number; t: Tally; randomP: number | null }[]; weights: { name: string; w: number }[]; model: LogitModel } | null;
  stopped?: boolean;
}

function randomP(outcomes: number[], wins: number): number | null {
  // outcomes: +1 = price went up over the trade, −1 = down (ties excluded)
  if (outcomes.length < 20) return null;
  let ge = 0;
  for (let k = 0; k < 1000; k++) {
    let w = 0;
    for (const o of outcomes) if ((Math.random() < 0.5 ? 1 : -1) === o) w++;
    if (w >= wins) ge++;
  }
  return ge / 1000;
}

export async function runTechBacktest(opts: {
  pair: string; symbol: string; tf: string; H: number; days?: number; minAgreement?: number; market24x7?: boolean;
  window?: number; onProgress?: (msg: string) => void | Promise<void>; shouldStop?: () => boolean;
  /** test hooks */ fetcher?: Parameters<typeof fetchHistory>[4]; now?: number; pauseMs?: number;
}): Promise<TechBacktestResult> {
  const { pair, symbol, tf, H } = opts;
  const tfMs = TF_MS[tf];
  if (!tfMs) throw new Error(`فريم غير مدعوم: ${tf}`);
  const W = opts.window ?? (tf === "1m" ? 900 : 450);
  const minAgreement = opts.minAgreement ?? DEFAULT_MIN_AGREEMENT;
  const days = opts.days ?? TECH_DEFAULT_DAYS[tf];
  const to = Math.floor((opts.now ?? Date.now()) / tfMs) * tfMs;
  const from = to - days * 86_400_000;
  await opts.onProgress?.("⏳ تحميل البيانات التاريخية من Dukascopy…");
  let bars = await fetchHistory(symbol, tf, from - (W + 10) * tfMs, to, opts.fetcher, opts.pauseMs ?? 250);
  if (bars.length > MAX_TEST_BARS + W) bars = bars.slice(bars.length - (MAX_TEST_BARS + W));
  if (bars.length < W + 200) throw new Error(`بيانات غير كافية (${bars.length} شمعة)`);
  const htfTf = TECH_HTF[tf];
  const htfBars = htfTf ? await fetchHistory(symbol, htfTf, bars[0].t - 80 * HTF_MS[htfTf], to, opts.fetcher, opts.pauseMs ?? 250) : [];
  const htf = htfTf && htfBars.length > 60 ? htfDirSeries(bars, tfMs, htfBars, HTF_MS[htfTf]) : new Array(bars.length).fill(0);

  const res: TechBacktestResult = {
    pair, tf, H, from: bars[W].t, to, bars: bars.length - W, minAgreement,
    verdict: { total: tally(), byRegime: {}, bySession: {}, byAgree: {}, randomP: null, trendControl: tally(), leanNoGates: tally() },
    gateBlocked: {}, strategies: {}, evidence: null,
  };
  const outcome = (i: number, dir: 1 | -1): "win" | "loss" | "tie" | null => {
    if (i + H >= bars.length) return null;
    if (bars[i + H].t - bars[i + 1].t > (H + 5) * tfMs) return null;     // expiry spans a market gap
    const e = bars[i + 1].open, x = bars[i + H].close;
    return x === e ? "tie" : (dir === 1 ? x > e : x < e) ? "win" : "loss";
  };
  const upDown = (i: number): number => { const e = bars[i + 1].open, x = bars[i + H].close; return x > e ? 1 : x < e ? -1 : 0; };

  // ── 1) Verdict replay ────────────────────────────────────────────────
  const tradeMoves: number[] = [];
  let busy = -1, busyLean = -1, lastYield = Date.now(), lastMsg = 0;
  const strBusy = new Map<string, number>();
  for (let i = W - 1; i + H < bars.length; i++) {
    if (Date.now() - lastYield > 15) { await yieldNow(); lastYield = Date.now(); if (opts.shouldStop?.()) { res.stopped = true; break; } }
    if (Date.now() - lastMsg > 5000) { lastMsg = Date.now(); await opts.onProgress?.(`⏳ إعادة تشغيل التحليل الفني: ${Math.round(100 * (i - W) / (bars.length - W))}%`); }
    const win = bars.slice(i - W + 1, i + 1);
    const A = analyzeWindow(win.map(b => ({ open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, time: b.t })),
      { market24x7: opts.market24x7, atMs: bars[i].t + tfMs });
    const v = technicalVerdict({ strategies: A.strategies, filters: A.filters, adx: A.ADX, htfDir: htf[i] as 1 | -1 | 0, minAgreement });
    // per-strategy standalone (one open trade per strategy)
    for (const s of A.strategies) {
      if (s.signal === "NEUTRAL" || i <= (strBusy.get(s.id) ?? -1)) continue;
      const r = outcome(i, s.signal === "BUY" ? 1 : -1);
      if (!r) continue;
      add((res.strategies[s.id] ??= { name: s.name, t: tally() }).t, r);
      strBusy.set(s.id, i + H);
    }
    if (v.lean === "NEUTRAL") continue;
    const ld: 1 | -1 = v.lean === "BUY" ? 1 : -1;
    const evidenceOk = v.evidence.length === 0;
    if (evidenceOk && i > busyLean) {                          // lean that passed the evidence rule, gates ignored
      const r = outcome(i, ld);
      if (r) { add(res.verdict.leanNoGates, r); busyLean = i + H; }
      if (r && v.gates.length) for (const g of v.gates) add(res.gateBlocked[g.split(":")[0].split("(")[0].trim()] ??= tally(), r);
    }
    if (v.direction === "HOLD" || i <= busy) continue;
    const r = outcome(i, ld);
    if (!r) continue;
    busy = i + H;
    add(res.verdict.total, r);
    add(res.verdict.byRegime[v.regime] ??= tally(), r);
    add(res.verdict.bySession[session(new Date(bars[i].t + tfMs).getUTCHours())] ??= tally(), r);
    add(res.verdict.byAgree[v.agreement >= 90 ? "90%+" : v.agreement >= 80 ? "80–89%" : `${minAgreement}–79%`] ??= tally(), r);
    const tf0 = A.filters.find(f => f.id === "trend_filter");
    if (tf0) { const r2 = outcome(i, tf0.allowsBuy ? 1 : -1); if (r2) add(res.verdict.trendControl, r2); }
    const mv = upDown(i);
    if (mv) tradeMoves.push(mv);
  }
  res.verdict.randomP = randomP(tradeMoves, res.verdict.total.win);

  // ── 2) Evidence model: fit on the first 70%, judge on the last 30% ───
  await opts.onProgress?.("⏳ تدريب نموذج الأدلة واختباره خارج العينة…");
  const { X, warm } = evidenceSeries(bars.map(b => ({ t: b.t, open: b.open, high: b.high, low: b.low, close: b.close })), htf);
  const idx: number[] = [];
  for (let i = Math.max(warm, W - 1); i + H < bars.length; i++) {
    if (X[i].some(v => !isFinite(v))) continue;
    if (bars[i + H].t - bars[i + 1].t > (H + 5) * tfMs) continue;
    if (upDown(i) === 0) continue;
    idx.push(i);
  }
  if (idx.length >= 600) {
    const cut = Math.floor(idx.length * 0.7);
    const train = idx.slice(0, cut), test = idx.slice(cut).filter(i => i > train[train.length - 1] + H);
    const model = fitLogit(train.map(i => X[i]), train.map(i => (upDown(i) > 0 ? 1 : 0)), 1.0, 400, 0.2);
    let brier = 0, base = 0;
    const pUp = train.filter(i => upDown(i) > 0).length / train.length;
    const ps = test.map(i => predictLogit(model, X[i]));
    test.forEach((i, k) => { const y = upDown(i) > 0 ? 1 : 0; brier += (ps[k] - y) ** 2; base += (pUp - y) ** 2; });
    const byThreshold = [0.53, 0.55, 0.57, 0.6].map(thr => {
      const t = tally(), mv: number[] = [];
      let b2 = -1;
      test.forEach((i, k) => {
        if (i <= b2) return;
        const p = ps[k], d: 1 | -1 | 0 = p >= thr ? 1 : p <= 1 - thr ? -1 : 0;
        if (!d) return;
        const r = outcome(i, d);
        if (!r) return;
        add(t, r); b2 = i + H;
        const m = upDown(i); if (m) mv.push(m);
      });
      return { thr, t, randomP: randomP(mv, t.win) };
    });
    res.evidence = {
      trainN: train.length, testN: test.length, brier: brier / test.length, brierBase: base / test.length, byThreshold,
      weights: EVIDENCE_NAMES.map((n, j) => ({ name: n, w: model.w[j] })).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)), model,
    };
  }
  return res;
}

// ─── Report (Telegram HTML) ───────────────────────────────────────────
const fmtT = (t: Tally) => {
  const wr = winRate(t), m = margin95(t), d = t.win + t.loss;
  if (!d) return "لا صفقات";
  return `${wr!.toFixed(1)}% ±${m!.toFixed(1)} (n=${d}، صافي ${netStakes(t) >= 0 ? "+" : ""}${netStakes(t).toFixed(1)})`;
};
const verdictWord = (t: Tally, p: number | null) => {
  const d = t.win + t.loss;
  if (d < 30) return "⚪ عيّنة صغيرة — لا حكم";
  const wr = winRate(t)!, lo = wr - margin95(t)!;
  const be = 100 / (1 + BINARY_PAYOUT_BT);
  if (lo > be && (p ?? 1) < 0.05) return "🟢 أفضل من التعادل بثقة إحصائية";
  if (wr > be && (p ?? 1) < 0.05) return "🟡 أعلى من التعادل لكن الهامش غير كافٍ";
  if ((p ?? 1) >= 0.05) return "🔴 لا يختلف عن اتجاه عشوائي";
  return "🔴 تحت نقطة التعادل";
};

export function techBacktestReport(r: TechBacktestResult): string {
  const be = (100 / (1 + BINARY_PAYOUT_BT)).toFixed(1);
  const d = (t: number) => new Date(t).toISOString().slice(0, 10);
  const L: string[] = [
    `🧪 <b>اختبار التحليل الفني — ${r.pair} ${r.tf} — مدة ${r.H} شمعة</b>`,
    `📅 ${d(r.from)} → ${d(r.to)} | ${r.bars} شمعة | التطابق ≥ ${r.minAgreement}% | التعادل ${be}%${r.stopped ? " | ⏹ أوقف مبكراً" : ""}`,
    `<i>نفس كود البوت الحي، بدون نظر للمستقبل، الدخول عند افتتاح الشمعة التالية. لا يشمل الأخبار ولا AI.</i>`,
    ``,
    `<b>① القرار الفني الحالي (الإشارات التي كان سيرسلها)</b>`,
    `النتيجة: ${fmtT(r.verdict.total)}`,
    `مقابل اتجاه عشوائي: p=${r.verdict.randomP?.toFixed(3) ?? "—"} → ${verdictWord(r.verdict.total, r.verdict.randomP)}`,
    `للمقارنة — دائماً مع SMA200 على نفس الشموع: ${fmtT(r.verdict.trendControl)}`,
    `الميل الفني بدون الفلاتر: ${fmtT(r.verdict.leanNoGates)}`,
  ];
  const tbl = (title: string, o: Record<string, Tally>) => {
    const e = Object.entries(o).filter(([, t]) => t.win + t.loss > 0);
    if (!e.length) return;
    L.push(``, `<b>${title}</b>`);
    for (const [k, t] of e.sort((a, b) => (b[1].win + b[1].loss) - (a[1].win + a[1].loss))) L.push(`• ${k}: ${fmtT(t)}`);
  };
  tbl("حسب حالة السوق", r.verdict.byRegime);
  tbl("حسب الجلسة (UTC)", r.verdict.bySession);
  tbl("حسب نسبة التطابق", r.verdict.byAgree);
  tbl("صفقات منعتها الفلاتر (لو دخلت)", r.gateBlocked);
  const st = Object.values(r.strategies).filter(s => s.t.win + s.t.loss >= 30)
    .map(s => ({ ...s, wr: winRate(s.t)! })).sort((a, b) => b.wr - a.wr);
  if (st.length) {
    L.push(``, `<b>② كل استراتيجية لوحدها</b>`);
    for (const s of st) L.push(`• ${s.name}: ${fmtT(s.t)}`);
  }
  if (r.evidence) {
    const e = r.evidence;
    L.push(``, `<b>③ نموذج الأدلة الجديد (تدريب 70% / اختبار 30% خارج العينة)</b>`,
      `تدريب ${e.trainN} شمعة، اختبار ${e.testN} | Brier ${e.brier.toFixed(4)} مقابل ${e.brierBase.toFixed(4)} للأساس ${e.brier < e.brierBase ? "✅ أفضل" : "❌ ليس أفضل"}`);
    for (const b of e.byThreshold) L.push(`• عتبة ${(b.thr * 100).toFixed(0)}%: ${fmtT(b.t)} | p=${b.randomP?.toFixed(3) ?? "—"} → ${verdictWord(b.t, b.randomP)}`);
    L.push(`أقوى العوامل: ${e.weights.slice(0, 5).map(w => `${w.name} ${w.w >= 0 ? "+" : ""}${w.w.toFixed(2)}`).join("، ")}`);
  } else L.push(``, `③ نموذج الأدلة: بيانات غير كافية للتدريب.`);
  L.push(``, `<i>±: هامش الخطأ 95%. "🟢" فقط يعني أفضلية مُثبتة؛ غير ذلك لا تعتمد عليه بأموال حقيقية.</i>`);
  return L.join("\n");
}
