/**
 * TECHNICAL-ANALYSIS REPLAY (/backtest_tech) — FOREX. Measures, on real history,
 * what the unified technical verdict, each strategy, each filter and the
 * evidence model are worth as forex trades (stop / target in ATR, after spread,
 * in R), before any of it is trusted live.
 *
 *  • Data: Dukascopy closed bars (paged backwards), the bot's own feed.
 *  • No lookahead: at bar i the verdict sees exactly the live window
 *    (the last `window` CLOSED bars) through the same code the bot runs
 *    (analyzeWindow → technicalVerdict); the higher timeframe is taken from HTF
 *    bars closed by then; the session filter uses the bar's own time.
 *  • Trade (fx-sim.ts): entry at the next bar's open with the spread, stop and
 *    target from the fill, both touched in one bar = stop, timeout = close;
 *    one open trade at a time per series.
 *  • Controls: the same entries with random long/short (1000 draws → p-value),
 *    and "always with the SMA200 side".
 *  • Evidence model: long and short logistic models fitted on the first 70% of
 *    the period (trades closed before the cut) and judged ONLY on the last 30%.
 * Not replayed: news, AI, slippage beyond the spread, swap.
 */
import { fetchHistory } from "./recent-backtest";
import { analyzeWindow } from "./market-analysis";
import { technicalVerdict, DEFAULT_MIN_AGREEMENT } from "./tech-verdict";
import { evidenceSeries, htfDirSeries, fitLogit, predictLogit, atrSeries, EVIDENCE_NAMES } from "./evidence";
import { DEFAULT_FX_PROFILE, fxProfile, fxSpread, simFx, rStats, randomDirP, fmtR, type FxProfile, type RStats } from "./fx-sim";

const TF_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000 };
export const TECH_HTF: Record<string, string> = { "1m": "15m", "5m": "1h", "15m": "4h", "30m": "4h", "1h": "1d", "4h": "1d" };
const HTF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
export const TECH_DEFAULT_DAYS: Record<string, number> = { "1m": 7, "5m": 30, "15m": 90, "30m": 150, "1h": 300, "4h": 900 };
const MAX_TEST_BARS = 12_000;

/** R results of one series of trades (chronological). */
interface RT { rs: number[] }
const rt = (): RT => ({ rs: [] });
const yieldNow = () => new Promise<void>(r => setImmediate(r));
const session = (h: number) => h < 7 ? "آسيا" : h < 12 ? "لندن" : h < 16 ? "تداخل لندن/نيويورك" : h < 21 ? "نيويورك" : "بعد الإغلاق";

export interface TechBacktestResult {
  pair: string; tf: string; profile: FxProfile; from: number; to: number; bars: number; minAgreement: number; avgSpreadPctR: number;
  verdict: { total: RT; byRegime: Record<string, RT>; bySession: Record<string, RT>; byAgree: Record<string, RT>;
    randomP: number | null; trendControl: RT; leanNoGates: RT };
  gateBlocked: Record<string, RT>;
  strategies: Record<string, { name: string; t: RT }>;
  evidence: { trainN: number; testN: number; byEdge: { edge: number; t: RT; randomP: number | null }[];
    weights: { name: string; w: number }[] } | null;
  stopped?: boolean;
}

export async function runTechBacktest(opts: {
  pair: string; symbol: string; tf: string; profile?: string; days?: number; minAgreement?: number; market24x7?: boolean;
  window?: number; onProgress?: (msg: string) => void | Promise<void>; shouldStop?: () => boolean;
  /** test hooks */ fetcher?: Parameters<typeof fetchHistory>[4]; now?: number; pauseMs?: number;
}): Promise<TechBacktestResult> {
  const { pair, symbol, tf } = opts;
  const prof = fxProfile(opts.profile) ?? DEFAULT_FX_PROFILE;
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
  const atr = atrSeries(bars);
  const spreadAt = (i: number) => fxSpread(pair, bars[Math.min(i + 1, bars.length - 1)].t) ?? 0;

  // simulated outcomes are cached per bar and side (many series reuse them)
  const simCache = new Map<number, ReturnType<typeof simFx>>();
  const sim = (i: number, dir: 1 | -1) => {
    const k = i * 2 + (dir === 1 ? 0 : 1);
    if (!simCache.has(k)) simCache.set(k, simFx(bars, i, dir, atr[i], prof, spreadAt(i)));
    return simCache.get(k)!;
  };
  let spSum = 0, spN = 0;
  const res: TechBacktestResult = {
    pair, tf, profile: prof, from: bars[W].t, to, bars: bars.length - W, minAgreement, avgSpreadPctR: 0,
    verdict: { total: rt(), byRegime: {}, bySession: {}, byAgree: {}, randomP: null, trendControl: rt(), leanNoGates: rt() },
    gateBlocked: {}, strategies: {}, evidence: null,
  };

  // ── 1) Verdict replay ────────────────────────────────────────────────
  const verdictLS: [number, number][] = [];
  let busy = -1, busyLean = -1, busyTrend = -1, lastYield = Date.now(), lastMsg = 0;
  const strBusy = new Map<string, number>();
  for (let i = W - 1; i + 1 < bars.length; i++) {
    if (Date.now() - lastYield > 15) { await yieldNow(); lastYield = Date.now(); if (opts.shouldStop?.()) { res.stopped = true; break; } }
    if (Date.now() - lastMsg > 5000) { lastMsg = Date.now(); await opts.onProgress?.(`⏳ إعادة تشغيل التحليل الفني: ${Math.round(100 * (i - W) / (bars.length - W))}%`); }
    if (!(atr[i] > 0)) continue;
    const win = bars.slice(i - W + 1, i + 1);
    const A = analyzeWindow(win.map(b => ({ open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, time: b.t })),
      { market24x7: opts.market24x7, atMs: bars[i].t + tfMs });
    const v = technicalVerdict({ strategies: A.strategies, filters: A.filters, adx: A.ADX, htfDir: htf[i] as 1 | -1 | 0, minAgreement });
    for (const s of A.strategies) {                             // each strategy alone (one open trade per strategy)
      if (s.signal === "NEUTRAL" || i <= (strBusy.get(s.id) ?? -1)) continue;
      const r = sim(i, s.signal === "BUY" ? 1 : -1);
      if (!r) continue;
      (res.strategies[s.id] ??= { name: s.name, t: rt() }).t.rs.push(r.R);
      strBusy.set(s.id, r.exit);
    }
    const tf0 = A.filters.find(f => f.id === "trend_filter");
    if (v.lean === "NEUTRAL") continue;
    const ld: 1 | -1 = v.lean === "BUY" ? 1 : -1;
    if (v.evidence.length === 0 && i > busyLean) {               // lean that passed the evidence rule, gates ignored
      const r = sim(i, ld);
      if (r) {
        res.verdict.leanNoGates.rs.push(r.R); busyLean = r.exit;
        for (const g of v.gates) (res.gateBlocked[g.split(":")[0].split("(")[0].trim()] ??= rt()).rs.push(r.R);
      }
    }
    if (v.direction === "HOLD" || i <= busy) continue;
    const r = sim(i, ld), opp = sim(i, ld === 1 ? -1 : 1);
    if (!r || !opp) continue;
    busy = r.exit;
    res.verdict.total.rs.push(r.R);
    spSum += spreadAt(i) / (prof.sl * atr[i]); spN++;
    verdictLS.push(ld === 1 ? [r.R, opp.R] : [opp.R, r.R]);
    (res.verdict.byRegime[v.regime] ??= rt()).rs.push(r.R);
    (res.verdict.bySession[session(new Date(bars[i].t + tfMs).getUTCHours())] ??= rt()).rs.push(r.R);
    (res.verdict.byAgree[v.agreement >= 90 ? "90%+" : v.agreement >= 80 ? "80–89%" : `${minAgreement}–79%`] ??= rt()).rs.push(r.R);
    if (tf0 && i > busyTrend) { const r2 = sim(i, tf0.allowsBuy ? 1 : -1); if (r2) { res.verdict.trendControl.rs.push(r2.R); busyTrend = r2.exit; } }
  }
  res.verdict.randomP = randomDirP(verdictLS, rStats(res.verdict.total.rs).mean);
  res.avgSpreadPctR = spN ? (spSum / spN) * 100 : 0;

  // ── 2) Evidence model: long/short models, fit on the first 70%, judged on the last 30% ──
  await opts.onProgress?.("⏳ تدريب نموذج الأدلة واختباره خارج العينة…");
  const { X, warm } = evidenceSeries(bars.map(b => ({ t: b.t, open: b.open, high: b.high, low: b.low, close: b.close })), htf);
  const rows: { i: number; L: number; S: number; exit: number }[] = [];
  for (let i = Math.max(warm, W - 1); i + 1 < bars.length; i++) {
    if (X[i].some(v => !isFinite(v)) || !(atr[i] > 0)) continue;
    const L = sim(i, 1), S = sim(i, -1);
    if (!L || !S) continue;
    rows.push({ i, L: L.R, S: S.R, exit: Math.max(L.exit, S.exit) });
  }
  if (rows.length >= 600) {
    const cutI = rows[Math.floor(rows.length * 0.7)].i;
    const train = rows.filter(r => r.exit < cutI), test = rows.filter(r => r.i >= cutI);
    const mL = fitLogit(train.map(r => X[r.i]), train.map(r => (r.L > 0 ? 1 : 0)), 1.0, 400, 0.2);
    const mS = fitLogit(train.map(r => X[r.i]), train.map(r => (r.S > 0 ? 1 : 0)), 1.0, 400, 0.2);
    const ev = (p: number) => p * (prof.tp / prof.sl) - (1 - p);
    const sides = test.map(r => { const eL = ev(predictLogit(mL, X[r.i])), eS = ev(predictLogit(mS, X[r.i])); return { e: Math.max(eL, eS), d: eL >= eS ? 1 : -1 }; });
    const byEdge = [0, 0.05, 0.1, 0.2].map(edge => {
      const t = rt(), ls: [number, number][] = [];
      let b2 = -1;
      test.forEach((r, k) => {
        if (r.i <= b2 || sides[k].e < edge) return;
        t.rs.push(sides[k].d === 1 ? r.L : r.S); ls.push([r.L, r.S]); b2 = r.exit;
      });
      return { edge, t, randomP: randomDirP(ls, rStats(t.rs).mean) };
    });
    res.evidence = {
      trainN: train.length, testN: test.length, byEdge,
      weights: EVIDENCE_NAMES.map((n, j) => ({ name: n, w: mL.w[j] - mS.w[j] })).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)),
    };
  }
  return res;
}

// ─── Report (Telegram HTML) ───────────────────────────────────────────
const fmtT = (t: RT) => {
  const s = rStats(t.rs);
  if (!s.n) return "لا صفقات";
  return `${fmtR(s.mean)} ±${(s.mean - s.lo).toFixed(2)} | فوز ${(s.wr * 100).toFixed(0)}% | PF ${isFinite(s.pf) ? s.pf.toFixed(2) : "∞"} | DD ${s.maxDD.toFixed(1)}R | n=${s.n}`;
};
const verdictWord = (s: RStats, p: number | null) => {
  if (s.n < 30) return "⚪ عيّنة صغيرة — لا حكم";
  if (s.lo > 0 && (p ?? 1) < 0.05) return "🟢 عائد موجب بعد السبريد بثقة إحصائية";
  if (s.mean > 0 && (p ?? 1) < 0.05) return "🟡 عائد موجب لكن الهامش غير كافٍ";
  if ((p ?? 1) >= 0.05) return "🔴 لا يختلف عن شراء/بيع عشوائي";
  return "🔴 عائد سالب بعد السبريد";
};

export function techBacktestReport(r: TechBacktestResult): string {
  const d = (t: number) => new Date(t).toISOString().slice(0, 10);
  const vs = rStats(r.verdict.total.rs);
  const L: string[] = [
    `🧪 <b>اختبار التحليل الفني (فوركس) — ${r.pair} ${r.tf}</b>`,
    `📅 ${d(r.from)} → ${d(r.to)} | ${r.bars} شمعة | ${r.profile.label}، مهلة ${r.profile.maxBars} شمعة | التطابق ≥ ${r.minAgreement}%${r.stopped ? " | ⏹ أوقف مبكراً" : ""}`,
    `<i>نفس كود المنصة، بدون نظر للمستقبل، الدخول عند افتتاح الشمعة التالية شاملاً السبريد (متوسطه ≈ ${r.avgSpreadPctR.toFixed(0)}% من 1R)، لمس الوقف والهدف في نفس الشمعة = خسارة. النتيجة بوحدات R (1R = المخاطرة). لا يشمل الأخبار ولا AI ولا السواب.</i>`,
    ``,
    `<b>① القرار الفني الحالي (الصفقات التي كان سيعطيها)</b>`,
    `النتيجة: ${fmtT(r.verdict.total)}`,
    `مقابل شراء/بيع عشوائي: p=${r.verdict.randomP?.toFixed(3) ?? "—"} → ${verdictWord(vs, r.verdict.randomP)}`,
    `للمقارنة — دائماً مع SMA200: ${fmtT(r.verdict.trendControl)}`,
    `الميل الفني بدون الفلاتر: ${fmtT(r.verdict.leanNoGates)}`,
  ];
  const tbl = (title: string, o: Record<string, RT>) => {
    const e = Object.entries(o).filter(([, t]) => t.rs.length > 0);
    if (!e.length) return;
    L.push(``, `<b>${title}</b>`);
    for (const [k, t] of e.sort((a, b) => b[1].rs.length - a[1].rs.length)) L.push(`• ${k}: ${fmtT(t)}`);
  };
  tbl("حسب حالة السوق", r.verdict.byRegime);
  tbl("حسب الجلسة (UTC)", r.verdict.bySession);
  tbl("حسب نسبة التطابق", r.verdict.byAgree);
  tbl("صفقات منعتها الفلاتر (لو دخلت)", r.gateBlocked);
  const st = Object.values(r.strategies).filter(s => s.t.rs.length >= 30)
    .map(s => ({ ...s, m: rStats(s.t.rs).mean })).sort((a, b) => b.m - a.m);
  if (st.length) {
    L.push(``, `<b>② كل استراتيجية لوحدها</b>`);
    for (const s of st) L.push(`• ${s.name}: ${fmtT(s.t)}`);
  }
  if (r.evidence) {
    const e = r.evidence;
    L.push(``, `<b>③ نموذج الأدلة (شراء/بيع، تدريب 70% / اختبار 30% خارج العينة)</b>`, `تدريب ${e.trainN} شمعة، اختبار ${e.testN}`);
    for (const b of e.byEdge) L.push(`• عائد متوقع ≥ ${fmtR(b.edge)}: ${fmtT(b.t)} | p=${b.randomP?.toFixed(3) ?? "—"} → ${verdictWord(rStats(b.t.rs), b.randomP)}`);
    L.push(`أقوى العوامل (شراء − بيع): ${e.weights.slice(0, 5).map(w => `${w.name} ${w.w >= 0 ? "+" : ""}${w.w.toFixed(2)}`).join("، ")}`);
  } else L.push(``, `③ نموذج الأدلة: بيانات غير كافية للتدريب.`);
  L.push(``, `<i>±: هامش الخطأ 95% لمتوسط R. "🟢" فقط يعني أفضلية مُثبتة؛ زوج وفريم واحد لا يكفيان — المعايرة المجمّعة (/calibrate_tech) هي الحكم.</i>`);
  return L.join("\n");
}
