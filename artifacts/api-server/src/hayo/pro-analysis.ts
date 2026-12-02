/**
 * PROFESSIONAL TECHNICAL ANALYSIS REPORT — the desk-style report shown on the
 * markets page (with and without AI): top-down multi-timeframe read, market
 * structure, clustered key levels, momentum / volatility, primary and
 * alternative scenarios, and a complete trade plan (entry zone, structural
 * stop, targets on real levels, R:R, invalidation) graded by confluence.
 *
 * Works for FX, metals, crypto, oil and indices. Uses CLOSED bars only;
 * swing points need 3 bars on each side, so the newest 3 bars never form one.
 */
import { atrSeries, emaSeries, rsiSeries, adxSeries, fxDay, type EvBar } from "./evidence";

export type Dir = 1 | -1 | 0;
export interface TfRead {
  tf: string; role?: "أعلى" | "الحالي" | "أدنى"; trend: Dir; trendLabel: string; strength: "قوي" | "متوسط" | "ضعيف";
  ema: string; structure: string; rsi: number; adx: number; macd: "صاعد" | "هابط" | "محايد"; note: string;
}
export interface Level { price: number; kinds: string[]; strength: 1 | 2 | 3; distAtr: number }
/** A trendline through swing highs (falling resistance) or swing lows (rising support). */
export interface TrendLine {
  kind: "support" | "resistance"; tf: string;
  p1: { t: number; price: number }; p2: { t: number; price: number };
  now: number; touches: number; broken: boolean; brokeBarsAgo: number | null; distAtr: number; label: string;
}
export interface TradePlan {
  action: "BUY" | "SELL" | "WAIT";
  entryType: "market" | "pullback" | "breakout" | "range" | "none";
  /** true = a pending order (stop entry beyond a level), not an entry now */
  pending: boolean;
  /** the side this plan is for, even when its action is WAIT (null = no side, e.g. mid-range) */
  side: "BUY" | "SELL" | null;
  entryLabel: string;
  entryFrom: number | null; entryTo: number | null;
  sl: number | null;
  tps: { price: number; rr: number; label: string }[];
  invalidation: string;
  grade: "A" | "B" | "C" | "—";
  confluence: number;                     // % of the counted factors that support the plan
  pros: string[]; cons: string[];
  blockers: string[];
  /** market situation: with the higher-frame trend (continuation), against it (reversal), a breakout, or a range */
  setup: "continuation" | "reversal" | "breakout" | "range";
  /** the strict HIGH-ACCURACY setup: grade A, aligned & strong higher-frame trend, continuation, not over-extended — the only regime that showed an edge in the lab */
  highAccuracy: boolean;
}
export interface Scenario { dir: "BUY" | "SELL"; title: string; trigger: string; targets: string; invalidation: string }
export interface ProReport {
  pair: string; tf: string; price: number; atr: number; decimals: number;
  bias: { dir: "BUY" | "SELL" | "NEUTRAL"; score: number; label: string };
  timeframes: TfRead[];
  structure: { event: string; lastHigh: number | null; lastLow: number | null; phase: string };
  momentum: { rsi: number; rsiZone: string; macd: string; divergence: string | null };
  volatility: { atr: number; atrPct: number; regime: string; adr: number | null; todayRange: number | null; adrUsedPct: number | null };
  resistances: Level[]; supports: Level[];
  trendlines: TrendLine[];
  plan: TradePlan;
  primary: Scenario | null; alternative: Scenario | null;
  risks: string[];
  summary: string;
}

const clip = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const last = <T>(a: T[]) => a[a.length - 1];

/** Confirmed swing points (k bars on each side). */
function swings(b: EvBar[], k = 3): { hi: { i: number; p: number }[]; lo: { i: number; p: number }[] } {
  const hi: { i: number; p: number }[] = [], lo: { i: number; p: number }[] = [];
  for (let i = k; i < b.length - k; i++) {
    let isH = true, isL = true;
    for (let j = i - k; j <= i + k && (isH || isL); j++) {
      if (j === i) continue;
      if (b[j].high >= b[i].high) isH = false;
      if (b[j].low <= b[i].low) isL = false;
    }
    if (isH) hi.push({ i, p: b[i].high });
    if (isL) lo.push({ i, p: b[i].low });
  }
  return { hi, lo };
}

/**
 * Best falling resistance line (through swing highs) and rising support line
 * (through swing lows): no bar pierced the line between its two anchors, it is
 * not broken long ago, most touches wins (then the most recent anchor).
 * Evaluated in TIME, so a higher-timeframe line projects onto `tNow`.
 */
export function findTrendlines(b: EvBar[], tf: string, atr: number, tNow: number, price: number): TrendLine[] {
  const n = b.length;
  if (n < 40 || !(atr > 0)) return [];
  const { hi, lo } = swings(b);
  const tol = 0.15 * atr;
  const out: TrendLine[] = [];
  for (const kind of ["resistance", "support"] as const) {
    const pts = (kind === "resistance" ? hi : lo).slice(-12);
    let best: { tl: TrendLine; score: number } | null = null;
    for (let a = 0; a < pts.length - 1; a++) for (let c = a + 1; c < pts.length; c++) {
      const A = pts[a], C = pts[c];
      if (C.i - A.i < 6) continue;
      if (kind === "resistance" ? !(C.p < A.p) : !(C.p > A.p)) continue;
      const tA = b[A.i].t, slope = (C.p - A.p) / (b[C.i].t - tA);
      const line = (t: number) => A.p + slope * (t - tA);
      let ok = true;
      for (let k = A.i + 1; k < C.i && ok; k++) if (kind === "resistance" ? b[k].high > line(b[k].t) + tol : b[k].low < line(b[k].t) - tol) ok = false;
      if (!ok) continue;
      let brokeAt = -1;
      for (let k = C.i + 1; k < n; k++) if (kind === "resistance" ? b[k].close > line(b[k].t) + tol : b[k].close < line(b[k].t) - tol) { brokeAt = k; break; }
      if (brokeAt >= 0 && n - 1 - brokeAt > 8) continue;          // broken long ago → stale
      let touches = 0;
      for (const s of pts) if (s.i >= A.i && Math.abs(s.p - line(b[s.i].t)) <= 1.5 * tol) touches++;
      const now = line(tNow);
      if (!isFinite(now) || Math.abs(now - price) > 8 * atr) continue;
      const score = touches * 1000 + C.i;
      if (!best || score > best.score) {
        const broken = brokeAt >= 0;
        best = { score, tl: {
          kind, tf, p1: { t: tA, price: A.p }, p2: { t: b[C.i].t, price: C.p }, now, touches, broken,
          brokeBarsAgo: broken ? n - 1 - brokeAt : null, distAtr: Math.abs(now - price) / atr,
          label: `${broken ? "خط اتجاه مكسور" : "خط اتجاه"} ${kind === "resistance" ? "هابط (يصل القمم)" : "صاعد (يصل القيعان)"} ${tf}`,
        } };
      }
    }
    if (best) out.push(best.tl);
  }
  return out;
}

function macdHist(c: number[]): number[] {
  const e12 = emaSeries(c, 12), e26 = emaSeries(c, 26);
  const m = c.map((_, i) => e12[i] - e26[i]);
  const s = emaSeries(m, 9);
  return m.map((v, i) => v - s[i]);
}

/** Trend read of one timeframe. */
export function readTimeframe(tf: string, b: EvBar[]): TfRead | null {
  if (b.length < 60) return null;
  const c = b.map(x => x.close), p = last(c);
  const e20 = last(emaSeries(c, 20)), e50 = last(emaSeries(c, 50));
  const e200 = c.length >= 200 ? last(emaSeries(c, 200)) : null;
  const e20s = emaSeries(c, 20), slope = e20s[e20s.length - 1] - e20s[e20s.length - 6];
  const align: Dir = p > e20 && e20 > e50 && (e200 === null || e50 > e200) ? 1
    : p < e20 && e20 < e50 && (e200 === null || e50 < e200) ? -1 : 0;
  const { hi, lo } = swings(b);
  let st: Dir = 0, stTxt = "بنية غير واضحة";
  if (hi.length >= 2 && lo.length >= 2) {
    const [h1, h2] = hi.slice(-2), [l1, l2] = lo.slice(-2);
    if (h2.p > h1.p && l2.p > l1.p) { st = 1; stTxt = "قمم وقيعان صاعدة (HH/HL)"; }
    else if (h2.p < h1.p && l2.p < l1.p) { st = -1; stTxt = "قمم وقيعان هابطة (LH/LL)"; }
    else stTxt = h2.p > h1.p ? "قمة أعلى وقاع أدنى (توسّع)" : "قمة أدنى وقاع أعلى (انضغاط)";
  }
  const { adx } = adxSeries(b), a = last(adx) || 0;
  const rsi = last(rsiSeries(c, 14)) || 50;
  const mh = macdHist(c), m0 = last(mh), m1 = mh[mh.length - 2];
  const score = align * 1 + st * 1 + Math.sign(slope) * 0.5;
  const trend: Dir = score >= 1.5 ? 1 : score <= -1.5 ? -1 : 0;
  const strength = a >= 25 ? "قوي" : a >= 18 ? "متوسط" : "ضعيف";
  const emaTxt = e200 === null
    ? `${p > e20 ? "فوق" : "تحت"} EMA20، EMA20 ${e20 > e50 ? ">" : "<"} EMA50`
    : `${p > e200 ? "فوق" : "تحت"} EMA200، EMA20 ${e20 > e50 ? ">" : "<"} EMA50`;
  return {
    tf, trend, trendLabel: trend === 1 ? "صاعد" : trend === -1 ? "هابط" : "عرضي / متذبذب", strength,
    ema: emaTxt, structure: stTxt, rsi, adx: a,
    macd: m0 > 0 && m0 >= m1 ? "صاعد" : m0 < 0 && m0 <= m1 ? "هابط" : "محايد",
    note: trend === 0 ? "لا اتجاه حاسم" : `اتجاه ${trend === 1 ? "صاعد" : "هابط"} ${strength}`,
  };
}

function roundStep(pair: string, price: number): number {
  if (pair === "BTCUSD") return 1000;
  if (pair === "ETHUSD") return 50;
  if (pair === "US30") return 250;
  if (pair === "XAUUSD") return 10;
  if (pair === "XAGUSD") return 0.5;
  if (pair === "USOIL") return 1;
  if (pair.includes("JPY")) return 0.5;
  return price > 5 ? 0.05 : 0.005;
}

export function buildProReport(inp: {
  pair: string; tf: string; decimals: number;
  bars: EvBar[];                                  // selected timeframe, CLOSED, oldest first
  /** the adjacent HIGHER timeframe (direction) — e.g. 15m for a 5m analysis */
  higher?: { tf: string; bars: EvBar[] } | null;
  /** the adjacent LOWER timeframe (entry timing / confirmation) — e.g. 1m for 5m */
  lower?: { tf: string; bars: EvBar[] } | null;
  /** daily bars for prior day / week levels and pivots */
  daily?: EvBar[] | null;
  price: number;                                  // live price
  news?: { danger: boolean; caution: boolean; label: string };
  poorData?: string | null;
  market24x7?: boolean;
  now?: number;
  /** expected spread in price units, and the % of the stop above which the trade is blocked */
  spread?: number | null; costBlockPct?: number;
}): ProReport {
  const { pair, tf, bars: b, price, decimals } = inp;
  const f = (v: number) => v.toFixed(decimals);
  const atrS = atrSeries(b), atr = last(atrS) || Math.abs(price) * 0.001;
  const main = readTimeframe(tf, b)!;
  main.role = "الحالي";
  const hiRead = inp.higher ? readTimeframe(inp.higher.tf, inp.higher.bars) : null;
  if (hiRead) hiRead.role = "أعلى";
  const loRead = inp.lower ? readTimeframe(inp.lower.tf, inp.lower.bars) : null;
  if (loRead) loRead.role = "أدنى";
  const highers = hiRead ? [hiRead] : [];
  const timeframes = [hiRead, main, loRead].filter((x): x is TfRead => !!x);   // higher → current → lower

  // ── Structure events (selected timeframe; lower timeframe = entry confirmation) ──
  const { hi, lo } = swings(b);
  const lastHigh = hi.length ? last(hi).p : null, lastLow = lo.length ? last(lo).p : null;
  const structureEvent = (b: EvBar[], trend: Dir, recentBars: number): { event: string; evDir: Dir } => {
  const { hi, lo } = swings(b);
  let event = "لا كسر بنية حديث", evDir: Dir = 0;
  const main = { trend };
  {
    // the most recent close beyond the last confirmed swing high / low
    const c = b.map(x => x.close);
    const H = hi.length ? last(hi) : null, L = lo.length ? last(lo) : null;
    let upAt = -1, dnAt = -1;
    if (H) for (let i = H.i + 1; i < b.length; i++) if (c[i] > H.p) { upAt = i; break; }
    if (L) for (let i = L.i + 1; i < b.length; i++) if (c[i] < L.p) { dnAt = i; break; }
    const recent = (i: number) => i >= 0 && b.length - 1 - i <= recentBars;
    if (recent(upAt) && upAt >= dnAt) {
      evDir = 1;
      event = main.trend === -1 || (hi.length >= 2 && hi[hi.length - 2].p > H!.p)
        ? `تغيّر طابع صاعد (CHoCH) بإغلاق فوق ${f(H!.p)}` : `كسر بنية صاعد (BOS) بإغلاق فوق ${f(H!.p)}`;
    } else if (recent(dnAt)) {
      evDir = -1;
      event = main.trend === 1 || (lo.length >= 2 && lo[lo.length - 2].p < L!.p)
        ? `تغيّر طابع هابط (CHoCH) بإغلاق تحت ${f(L!.p)}` : `كسر بنية هابط (BOS) بإغلاق تحت ${f(L!.p)}`;
    }
  }
  return { event, evDir };
  };
  const { event, evDir } = structureEvent(b, main.trend, 20);
  const lowEv = inp.lower && loRead ? structureEvent(inp.lower.bars, loRead.trend, 15) : null;
  const e20 = last(emaSeries(b.map(x => x.close), 20));
  const stretch = (price - e20) / atr;
  const phase = main.trend === 0 ? "تذبذب داخل نطاق"
    : (main.trend === 1 ? stretch < -0.3 : stretch > 0.3) ? "تصحيح داخل الاتجاه"
    : Math.abs(stretch) > 2 ? "اندفاع ممتد بعيد عن المتوسط" : "استمرار الاتجاه";

  // ── Momentum & divergence ──────────────────────────────────────────
  const rsiS = rsiSeries(b.map(x => x.close), 14), rsi = last(rsiS) || 50;
  let divergence: string | null = null;
  if (hi.length >= 2) { const [a, c] = hi.slice(-2); if (c.p > a.p && rsiS[c.i] < rsiS[a.i] - 2 && b.length - c.i <= 30) divergence = "دايفرجنس هابط (قمة سعرية أعلى مع RSI أدنى)"; }
  if (!divergence && lo.length >= 2) { const [a, c] = lo.slice(-2); if (c.p < a.p && rsiS[c.i] > rsiS[a.i] + 2 && b.length - c.i <= 30) divergence = "دايفرجنس صاعد (قاع سعري أدنى مع RSI أعلى)"; }
  const rsiZone = rsi >= 70 ? "تشبّع شرائي" : rsi <= 30 ? "تشبّع بيعي" : rsi >= 55 ? "زخم إيجابي" : rsi <= 45 ? "زخم سلبي" : "محايد";

  // ── Volatility ─────────────────────────────────────────────────────
  const hist = atrS.slice(-300).filter(v => v > 0);
  const atrPct = hist.length ? hist.filter(v => v < atr).length / hist.length : 0.5;
  const regime = atrPct >= 0.9 ? "تقلب مرتفع جداً" : atrPct >= 0.6 ? "تقلب فوق المتوسط" : atrPct >= 0.25 ? "تقلب طبيعي" : "تقلب منخفض (سوق هادئ)";
  let adr: number | null = null, todayRange: number | null = null;
  {
    const days = new Map<number, { h: number; l: number }>();
    for (const x of b) { const d = fxDay(x.t), e = days.get(d); if (e) { e.h = Math.max(e.h, x.high); e.l = Math.min(e.l, x.low); } else days.set(d, { h: x.high, l: x.low }); }
    const ds = [...days.entries()].sort((a, c) => a[0] - c[0]).map(([, v]) => v.h - v.l);
    if (ds.length >= 4 && b.length >= 2 && (b[1].t - b[0].t) < 86_400_000) {
      todayRange = last(ds); const prev = ds.slice(-11, -1);
      adr = prev.reduce((s, v) => s + v, 0) / prev.length;
    }
  }

  // ── Key levels (clustered) ─────────────────────────────────────────
  const cand: { p: number; w: number; k: string }[] = [];
  const addSw = (bb: EvBar[], w: number, name: string) => {
    const s = swings(bb);
    for (const h of s.hi.slice(-12)) cand.push({ p: h.p, w, k: `قمة ${name}` });
    for (const l of s.lo.slice(-12)) cand.push({ p: l.p, w, k: `قاع ${name}` });
  };
  addSw(b, 1, tf);
  if (inp.higher) addSw(inp.higher.bars, 2, inp.higher.tf);
  // prior FX day / week high-low, daily classic pivots
  {
    const intraday = [b, ...(inp.higher ? [inp.higher.bars] : [])].find(bb => bb.length > 2 && (bb[1].t - bb[0].t) < 86_400_000 && bb.length * (bb[1].t - bb[0].t) > 10 * 86_400_000);
    const src = intraday ?? (inp.daily && inp.daily.length >= 3 ? inp.daily : b);
    const days = new Map<number, { h: number; l: number; c: number }>();
    for (const x of src) { const d = fxDay(x.t), e = days.get(d); if (e) { e.h = Math.max(e.h, x.high); e.l = Math.min(e.l, x.low); e.c = x.close; } else days.set(d, { h: x.high, l: x.low, c: x.close }); }
    const today = fxDay(inp.now ?? Date.now());
    const keys = [...days.keys()].sort((a, c) => a - c).filter(d => d <= today);
    const pdKey = keys.filter(d => d < today).slice(-1)[0];
    if (pdKey !== undefined) {
      const pd = days.get(pdKey)!;
      cand.push({ p: pd.h, w: 2, k: "قمة الأمس" }, { p: pd.l, w: 2, k: "قاع الأمس" });
      const P = (pd.h + pd.l + pd.c) / 3;
      cand.push({ p: P, w: 1, k: "Pivot اليومي" }, { p: 2 * P - pd.l, w: 1, k: "R1" }, { p: 2 * P - pd.h, w: 1, k: "S1" },
        { p: P + (pd.h - pd.l), w: 1, k: "R2" }, { p: P - (pd.h - pd.l), w: 1, k: "S2" });
      const wk = (d: number) => Math.floor((d - 4) / 7);
      const curW = wk(today), prevW = keys.filter(d => wk(d) === curW - 1);
      if (prevW.length >= 3) {
        cand.push({ p: Math.max(...prevW.map(d => days.get(d)!.h)), w: 3, k: "قمة الأسبوع الماضي" },
          { p: Math.min(...prevW.map(d => days.get(d)!.l)), w: 3, k: "قاع الأسبوع الماضي" });
      }
    }
  }
  const tNow = b[b.length - 1].t;
  const trendlines: TrendLine[] = [
    ...findTrendlines(b, tf, atr, tNow, price),
    ...(inp.higher ? findTrendlines(inp.higher.bars, inp.higher.tf, last(atrSeries(inp.higher.bars)) || atr, tNow, price) : []),
  ];
  for (const tl of trendlines) cand.push({ p: tl.now, w: tl.broken ? 1 : 1.5 + 0.5 * Math.max(0, tl.touches - 2) + (tl.tf === tf ? 0 : 1), k: tl.label });
  const step = roundStep(pair, price);
  for (let k = -2; k <= 2; k++) cand.push({ p: (Math.round(price / step) + k) * step, w: 0.5, k: "رقم نفسي" });
  const zones: { p: number; w: number; kinds: Set<string> }[] = [];
  for (const c of cand.filter(c => isFinite(c.p) && Math.abs(c.p - price) <= 12 * atr).sort((a, c) => a.p - c.p)) {
    const z = zones[zones.length - 1];
    if (z && c.p - z.p <= 0.35 * atr) { z.p = (z.p * z.w + c.p * c.w) / (z.w + c.w); z.w += c.w; z.kinds.add(c.k); }
    else zones.push({ p: c.p, w: c.w, kinds: new Set([c.k]) });
  }
  const toLevel = (z: { p: number; w: number; kinds: Set<string> }): Level => ({
    price: z.p, kinds: [...z.kinds].slice(0, 4), strength: z.w >= 5 ? 3 : z.w >= 2.5 ? 2 : 1, distAtr: Math.abs(z.p - price) / atr,
  });
  // levels AT the price are the most important ones — never dropped: above or equal → resistance, below → support
  const resistances = zones.filter(z => z.p >= price && z.w >= 1).sort((a, c) => a.p - c.p).slice(0, 5).map(toLevel);
  const supports = zones.filter(z => z.p < price && z.w >= 1).sort((a, c) => c.p - a.p).slice(0, 5).map(toLevel);

  // ── Bias (top-down) ────────────────────────────────────────────────
  // top-down: higher frame = direction (40%), current frame (35%), its structure
  // event (15%), lower frame = timing (10%)
  let score = (hiRead ? 0.4 * hiRead.trend : 0) + (hiRead ? 0.35 : 0.7) * main.trend + 0.15 * evDir + (loRead ? 0.1 * loRead.trend : 0);
  const mom = (rsi >= 55 ? 1 : rsi <= 45 ? -1 : 0) * 0.5 + (main.macd === "صاعد" ? 0.5 : main.macd === "هابط" ? -0.5 : 0);
  score = Math.round(clip(score * 100 + mom * 10, -100, 100));
  const biasDir = score >= 25 ? "BUY" : score <= -25 ? "SELL" : "NEUTRAL";
  const biasLabel = biasDir === "NEUTRAL" ? "محايد — لا تحيّز واضح" : `${biasDir === "BUY" ? "صاعد" : "هابط"} ${Math.abs(score) >= 60 ? "قوي" : Math.abs(score) >= 40 ? "متوسط" : "ضعيف"}`;

  // ── Trade plan ─────────────────────────────────────────────────────
  const blockers: string[] = [];
  if (inp.poorData) blockers.push(`بيانات السوق غير صالحة: ${inp.poorData}`);
  if (inp.news?.danger) blockers.push(inp.news.label);
  const risks: string[] = [];
  if (inp.news?.caution && !inp.news.danger) risks.push(inp.news.label);
  if (atrPct >= 0.9) risks.push("التقلب في أعلى مستوياته — قلّل حجم الصفقة");
  if (atrPct < 0.15) risks.push("السوق هادئ جداً — الحركة قد لا تكفي للوصول إلى الأهداف");
  if (adr && todayRange && todayRange >= adr * 0.9) risks.push(`السعر قطع ${Math.round(todayRange / adr * 100)}% من مداه اليومي المعتاد — مساحة الحركة المتبقية اليوم محدودة`);
  const hUtc = new Date(inp.now ?? Date.now()).getUTCHours();
  const lowLiq = !inp.market24x7 && (hUtc >= 21 || hUtc < 1);
  if (lowLiq) risks.push("خارج ساعات السيولة (بعد إغلاق نيويورك) — سبريد أوسع");

  const mkPlan = (d: 1 | -1): TradePlan => {
    const above = resistances, below = supports;
    const favor = d === 1 ? below : above, against = d === 1 ? above : below;   // levels behind / ahead of the trade
    // A level right ahead, or a STRONG level / trendline within 1.2 ATR, stops the
    // move: no entry into it — only a pending order beyond it after a close.
    const isStrong = (l: Level) => l.strength >= 2 || l.kinds.some(k => k.startsWith("خط اتجاه") && !k.includes("مكسور"));
    const near = against.find(l => l.distAtr < 0.4) ?? against.find(l => isStrong(l) && l.distAtr < 1.2);
    let entryType: TradePlan["entryType"] = "market", entry = price, entryFrom = price, entryTo = price;
    let entryLabel = `دخول من السعر الحالي ${f(price)}`;
    if (near) {
      entryType = "breakout";
      entry = near.price + d * 0.15 * atr; entryFrom = entry; entryTo = entry + d * 0.2 * atr;
      entryLabel = `${d === 1 ? (isStrong(near) ? "مقاومة قوية" : "مقاومة") : (isStrong(near) ? "دعم قوي" : "دعم")} أمام السعر عند ${f(near.price)} (${near.kinds.slice(0, 2).join("، ")}) — لا دخول قبل ${d === 1 ? "اختراقه وإغلاق شمعة فوقه" : "كسره وإغلاق شمعة تحته"}؛ أمر معلّق ${d === 1 ? "Buy Stop" : "Sell Stop"} قرب ${f(entry)}`;
    } else if (d * stretch > 1.2) {
      entryType = "pullback";
      const zoneP = favor[0] && Math.abs(favor[0].price - price) <= 2.5 * atr ? (d === 1 ? Math.max(favor[0].price, e20 - 0.2 * atr) : Math.min(favor[0].price, e20 + 0.2 * atr)) : e20;
      entry = zoneP; entryFrom = zoneP; entryTo = zoneP + d * 0.3 * atr;
      entryLabel = `السعر ممتد ${Math.abs(stretch).toFixed(1)} ATR عن متوسطه — انتظر ارتداداً إلى منطقة ${f(Math.min(entryFrom, entryTo))}–${f(Math.max(entryFrom, entryTo))}`;
    }
    // structural stop: beyond the nearest level / swing behind the entry
    // stop behind STRUCTURE: the strongest level behind the entry within 2 ATR (★★★, then ★★), else the nearest
    const behindAll = favor.filter(l => d * (entry - l.price) > 0.3 * atr);
    const within2 = behindAll.filter(l => d * (entry - l.price) <= 2 * atr);
    const behind = within2.find(l => l.strength === 3) ?? within2.find(l => l.strength >= 2) ?? behindAll[0];
    const swing = d === 1 ? lo.filter(s => s.p < entry - 0.3 * atr).slice(-1)[0]?.p : hi.filter(s => s.p > entry + 0.3 * atr).slice(-1)[0]?.p;
    const struct = behind ? behind.price : swing;
    let sl = struct !== undefined ? struct - d * 0.25 * atr : entry - d * 1.5 * atr;
    let dist = d * (entry - sl);
    if (dist < 0.8 * atr) sl = entry - d * 0.8 * atr;
    if (dist > 3 * atr) sl = entry - d * 2 * atr;
    dist = d * (entry - sl);
    const planBlockers = [...blockers];
    const costPct = inp.spread && dist > 0 ? (inp.spread / dist) * 100 : null;
    // targets on real levels ahead, at least 1R / 1.8R / 2.8R
    const ahead = against.filter(l => d * (l.price - entry) > 0.3 * atr).map(l => l.price);
    const pick = (minR: number, after: number) => {
      // a real level between minR and minR+1.5 R; a far level is not a realistic target
      const lv = ahead.find(p => d * (p - entry) >= minR * dist && d * (p - entry) <= (minR + 1.5) * dist && d * (p - after) > 0.3 * atr);
      return lv ?? entry + d * Math.max(minR, d * (after - entry) / dist + 0.8) * dist;
    };
    const tp1 = pick(1, entry), tp2 = pick(1.8, tp1), tp3 = pick(2.8, tp2);
    const rr = (p: number) => d * (p - entry) / dist;
    const lbl = (p: number) => ahead.some(a => Math.abs(a - p) < 1e-12) ? (against.find(l => Math.abs(l.price - p) < 1e-12)?.kinds[0] ?? "مستوى") : "امتداد بالـ R";
    const tps = [tp1, tp2, tp3].map((p, k) => ({ price: p, rr: rr(p), label: `TP${k + 1} — ${lbl(p)}` }));
    // confluence
    const pros: string[] = [], cons: string[] = [];
    const nm = (x: TfRead) => `الإطار الأعلى ${x.tf}`;
    for (const h of highers) (h.trend === d ? pros : h.trend === -d ? cons : []).push(`${nm(h)} ${h.trendLabel} (${h.structure})`);
    if (loRead && inp.lower) {
      if (lowEv && lowEv.evDir === d) pros.push(`تأكيد دخول على الإطار الأدنى ${inp.lower.tf}: ${lowEv.event}`);
      else if (loRead.trend === d) pros.push(`الإطار الأدنى ${inp.lower.tf} ${loRead.trendLabel} — التوقيت مناسب`);
      else if (loRead.trend === -d || (lowEv && lowEv.evDir === -d)) cons.push(`الإطار الأدنى ${inp.lower.tf} لم يؤكد بعد (${lowEv && lowEv.evDir === -d ? lowEv.event : loRead.trendLabel}) — انتظر كسر بنية ${d === 1 ? "صاعد" : "هابط"} على ${inp.lower.tf} للدخول`);
    }
    if (main.trend === d) pros.push(`الإطار الحالي ${tf} ${main.trendLabel} ${main.strength}`); else if (main.trend === -d) cons.push(`الإطار الحالي ${tf} ${main.trendLabel}`);
    if (evDir === d) pros.push(event); else if (evDir === -d) cons.push(event);
    if (d === 1 ? rsi >= 55 && rsi < 70 : rsi <= 45 && rsi > 30) pros.push(`RSI ${rsi.toFixed(0)} — ${rsiZone}`);
    if (d === 1 ? rsi >= 72 : rsi <= 28) cons.push(`RSI ${rsi.toFixed(0)} — ${rsiZone}`);
    if (main.macd === (d === 1 ? "صاعد" : "هابط")) pros.push(`MACD ${main.macd}`); else if (main.macd === (d === 1 ? "هابط" : "صاعد")) cons.push(`MACD ${main.macd}`);
    if (divergence) (divergence.includes(d === 1 ? "صاعد" : "هابط") ? pros : cons).push(divergence);
    if (favor[0] && favor[0].distAtr <= 1 && entryType !== "breakout") pros.push(`السعر قرب ${d === 1 ? "دعم" : "مقاومة"} ${f(favor[0].price)} (${favor[0].kinds.join("، ")})`);
    if (near && near.distAtr < 0.6 && entryType !== "breakout") cons.push(`${d === 1 ? "مقاومة" : "دعم"} قريب جداً ${f(near.price)} (${near.kinds[0]})`);
    if (entryType === "breakout" && near) cons.push(`${d === 1 ? "مقاومة" : "دعم"} ${f(near.price)} (${near.kinds[0]}) يعيق الحركة — الصفقة مشروطة بكسره`);
    for (const tl of trendlines) {
      const withTrade = d === 1 ? tl.kind === "support" : tl.kind === "resistance";
      const behind = d === 1 ? tl.now < price : tl.now > price;      // the line lies behind the trade (supports it)
      if (!tl.broken && withTrade && behind && tl.distAtr <= 1.2) pros.push(`السعر ${d === 1 ? "فوق" : "تحت"} ${tl.label} (${tl.touches} لمسات) عند ${f(tl.now)}`);
      if (!tl.broken && withTrade && !behind) cons.push(`السعر اخترق ${tl.label} عند ${f(tl.now)} — الخط لم يعد يدعم الصفقة`);
      if (!tl.broken && !withTrade && !behind && tl.distAtr <= 1.0) cons.push(`${tl.label} ${d === 1 ? "فوق" : "تحت"} السعر عند ${f(tl.now)} (${tl.touches} لمسات)`);
      if (!tl.broken && !withTrade && behind) pros.push(`السعر تجاوز ${tl.label} عند ${f(tl.now)}`);
      if (tl.broken && !withTrade && (tl.brokeBarsAgo ?? 99) <= 5) pros.push(`كسر ${tl.label.replace("خط اتجاه مكسور", "خط الاتجاه")}${tl.brokeBarsAgo ? ` قبل ${tl.brokeBarsAgo} شمعة` : " على الشمعة الأخيرة"}`);
      if (tl.broken && withTrade && (tl.brokeBarsAgo ?? 99) <= 5) cons.push(`كُسر ${tl.label.replace("خط اتجاه مكسور", "خط الاتجاه")}${tl.brokeBarsAgo ? ` قبل ${tl.brokeBarsAgo} شمعة` : " على الشمعة الأخيرة"}`);
    }
    // a strong level / trendline between the entry and TP1 can stop the move first
    const wall2 = against.find(l => isStrong(l) && l !== near && d * (l.price - entry) > 0.1 * atr && d * (l.price - tp1) < 0);
    if (wall2) cons.push(`${d === 1 ? "مقاومة قوية" : "دعم قوي"} عند ${f(wall2.price)} (${wall2.kinds.slice(0, 2).join("، ")}) قبل الهدف الأول — قد يوقف الحركة؛ خذ جزءاً من الربح عنده`);
    if (costPct !== null && costPct >= (inp.costBlockPct ?? 60)) planBlockers.push(`السبريد ≈ ${costPct.toFixed(0)}% من وقف الخسارة على ${tf} — الصفقة تبدأ بخسارة كبيرة؛ ${lowLiq || hUtc < 7 ? "السوق هادئ والسبريد أعلى الآن — انتظر جلسة لندن (10:00 بتوقيت تركيا) أو " : ""}استخدم فريماً أعلى`);
    else if (costPct !== null && costPct >= 20) cons.push(`السبريد ≈ ${costPct.toFixed(0)}% من الوقف — يقلل العائد الفعلي (يفضّل حساب ECN بسبريد منخفض)`);
    if (d * stretch > 2.2) cons.push(`السعر ممتد ${Math.abs(stretch).toFixed(1)} ATR عن EMA20 — خطر ارتداد`);
    if (tps[1].rr >= 2) pros.push(`عائد:مخاطرة 1:${tps[1].rr.toFixed(1)} حتى TP2`); else if (tps[1].rr < 1.5) cons.push(`عائد:مخاطرة ضعيف 1:${tps[1].rr.toFixed(1)}`);
    if (atrPct < 0.15 || atrPct >= 0.95) cons.push(regime);
    if (lowLiq) cons.push("سيولة منخفضة الآن");
    if (inp.news?.caution) cons.push("خبر عالي التأثير قريب");
    const net = pros.length - cons.length;
    let grade: TradePlan["grade"] = pros.length >= 6 && cons.length <= 1 && tps[1].rr >= 2 ? "A" : pros.length >= 4 && net >= 2 ? "B" : net >= 1 ? "C" : "—";
    // against EVERY higher timeframe → at most a C (counter-trend trade)
    if (highers.length && highers.every(h => h.trend === -d) && (grade === "A" || grade === "B")) { grade = "C"; cons.push("صفقة عكس اتجاه الإطار الأعلى — حجم أصغر وأهداف أقرب"); }
    // Top-down discipline: counting small factors must not make a strong setup.
    //  • A needs the higher frame WITH the trade and the current frame with it (trend or a structure break);
    //  • a sideways higher frame caps the grade at B;
    //  • higher AND current frame both sideways → at most C (no auto signal).
    const hiWith = !hiRead || hiRead.trend === d, hiFlat = !!hiRead && hiRead.trend === 0;
    const mainWith = main.trend === d || evDir === d;
    const rank = { "A": 3, "B": 2, "C": 1, "—": 0 } as const;
    const cap = (g: TradePlan["grade"], why: string) => { if (rank[grade] > rank[g]) { grade = g; cons.push(why); } };
    if (hiFlat && main.trend === 0) cap("C", `الإطار الأعلى ${hiRead!.tf} والحالي ${tf} بلا اتجاه — إشارة ضعيفة`);
    else if (hiFlat) cap("B", `الإطار الأعلى ${hiRead!.tf} بلا اتجاه`);
    if (!(hiWith && mainWith)) cap("B", "لا توافق كامل بين الإطار الأعلى والحالي");
    const conf = Math.round(100 * pros.length / Math.max(1, pros.length + cons.length));
    // Trend-continuation vs reversal, and the strict high-accuracy regime. The lab
    // showed classic indicators have NO directional edge on FX majors intraday, but a
    // measurable one in aligned higher-frame trends (metals on 4h) — so a high-accuracy
    // signal fires ONLY there: grade A, the higher frame trending (strong) WITH the trade,
    // the current frame with it, a continuation entry, and not already over-extended.
    const alignedTrend = !!hiRead && hiRead.trend === d && main.trend === d;
    const strongHi = !!hiRead && (hiRead.adx >= 22 || hiRead.strength === "قوي");
    const setup: TradePlan["setup"] = entryType === "breakout" ? "breakout"
      : hiRead && hiRead.trend === d ? "continuation"
      : hiRead && hiRead.trend === -d ? "reversal"
      : main.trend === d ? "continuation" : main.trend === -d ? "reversal" : "range";
    const highAccuracy = grade === "A" && alignedTrend && strongHi && setup === "continuation" && evDir !== -d && !(d * stretch > 2.0);
    return {
      action: grade === "—" || planBlockers.length ? "WAIT" : d === 1 ? "BUY" : "SELL", side: d === 1 ? "BUY" : "SELL",
      entryType, pending: entryType === "breakout", entryLabel, entryFrom, entryTo, sl, tps,
      invalidation: `${d === 1 ? "إغلاق تحت" : "إغلاق فوق"} ${f(sl)} يلغي السيناريو`,
      grade, confluence: conf, pros, cons, blockers: planBlockers, setup, highAccuracy,
    };
  };

  let plan: TradePlan;
  let primary: Scenario | null = null, alternative: Scenario | null = null;
  if (biasDir !== "NEUTRAL") {
    const d: 1 | -1 = biasDir === "BUY" ? 1 : -1;
    plan = mkPlan(d);
    if (plan.action === "WAIT" && !plan.blockers.length) plan.entryLabel = `لا تلاقٍ كافٍ للدخول الآن — ${plan.cons[0] ?? "انتظر تأكيداً"}`;
    primary = { dir: biasDir, title: `السيناريو المرجّح: ${d === 1 ? "صعود" : "هبوط"}`, trigger: plan.entryLabel,
      targets: plan.tps.map(t => `${f(t.price)} (${t.rr.toFixed(1)}R)`).join(" ← "), invalidation: plan.invalidation };
    const key = d === 1 ? supports[0] : resistances[0];
    const next = d === 1 ? supports[1] : resistances[1];
    const wall = plan.entryType === "breakout" ? (d === 1 ? resistances : supports).find(l => Math.abs(l.price - (plan.entryFrom ?? price)) < 0.3 * atr) : undefined;
    if (wall && key) alternative = { dir: d === 1 ? "SELL" : "BUY", title: `السيناريو البديل: ارتداد من ${d === 1 ? "المقاومة" : "الدعم"}`,
      trigger: `رفض واضح من ${f(wall.price)} (${wall.kinds[0]}) — شمعة انعكاسية أو فشل في الإغلاق ${d === 1 ? "فوقه" : "تحته"}`,
      targets: `${f(key.price)} (${key.kinds[0]})${next ? ` ← ${f(next.price)}` : ""}`,
      invalidation: `إغلاق ${d === 1 ? "فوق" : "تحت"} ${f(wall.price + d * 0.3 * atr)}` };
    else if (key) alternative = { dir: d === 1 ? "SELL" : "BUY", title: `السيناريو البديل: ${d === 1 ? "هبوط" : "صعود"}`,
      trigger: `${d === 1 ? "كسر وإغلاق تحت" : "اختراق وإغلاق فوق"} ${f(key.price)} (${key.kinds[0]})`,
      targets: next ? `${f(next.price)} (${next.kinds[0]})` : `${f(key.price - d * 1.5 * atr)}`,
      invalidation: `عودة ${d === 1 ? "فوق" : "تحت"} ${f(key.price)}` };
  } else {
    // range: buy the floor / sell the ceiling, no trade in the middle
    const s = supports[0], r = resistances[0];
    const buy = mkPlan(1), sell = mkPlan(-1);
    const nearS = s && s.distAtr <= 0.8, nearR = r && r.distAtr <= 0.8;
    plan = nearS && !nearR && buy.entryType !== "breakout" ? { ...buy, entryType: "range", pending: false, entryLabel: `التحيّز مختلط بين الأطر والسعر عند دعم ${f(s.price)} — شراء من الدعم`, action: buy.action }
      : nearR && !nearS && sell.entryType !== "breakout" ? { ...sell, entryType: "range", pending: false, entryLabel: `التحيّز مختلط بين الأطر والسعر عند مقاومة ${f(r.price)} — بيع من المقاومة`, action: sell.action }
      : { ...buy, action: "WAIT", side: null, entryType: "none", pending: false, grade: "—", blockers: [...blockers], entryFrom: null, entryTo: null, sl: null, tps: [],
          entryLabel: s && r ? `التحيّز مختلط والسعر بين ${f(s.price)} و${f(r.price)} — انتظر وصوله إلى أحد المستويين` : "لا تحيّز واضح — انتظر",
          pros: [], cons: ["لا تحيّز واضح على الأطر"], invalidation: "—" };
    if (s) primary = { dir: "BUY", title: "سيناريو الشراء من الدعم", trigger: `ارتداد من ${f(s.price)} (${s.kinds[0]})`, targets: r ? f(r.price) : "—", invalidation: `إغلاق تحت ${f(s.price - 0.3 * atr)}` };
    if (r) alternative = { dir: "SELL", title: "سيناريو البيع من المقاومة", trigger: `ارتداد من ${f(r.price)} (${r.kinds[0]})`, targets: s ? f(s.price) : "—", invalidation: `إغلاق فوق ${f(r.price + 0.3 * atr)}` };
  }

  // ── Executive summary ──────────────────────────────────────────────
  const tfTxt = timeframes.map(t => `${t.role === "أعلى" ? "الأعلى" : t.role === "أدنى" ? "الأدنى" : "الحالي"} ${t.tf} ${t.trendLabel}`).join("، ");
  const lvTxt = [resistances[0] && `أقرب مقاومة ${f(resistances[0].price)} (${resistances[0].kinds[0]})`, supports[0] && `أقرب دعم ${f(supports[0].price)} (${supports[0].kinds[0]})`].filter(Boolean).join(" و");
  const planTxt = plan.action === "WAIT"
    ? `التوصية: انتظار — ${plan.blockers[0] ?? plan.entryLabel}.`
    : `التوصية: ${plan.action === "BUY" ? (plan.pending ? "شراء معلّق" : "شراء") : (plan.pending ? "بيع معلّق" : "بيع")} (تقييم ${plan.grade}) — ${plan.entryLabel}، وقف ${f(plan.sl!)}، أهداف ${plan.tps.map(t => f(t.price)).join(" / ")}. ${plan.invalidation}.`;
  const summary = `${pair} على ${tf}: التحيّز العام ${biasLabel} (${tfTxt}). المرحلة الحالية: ${phase}؛ ${event}. ${lvTxt ? lvTxt + "." : ""} الزخم: RSI ${rsi.toFixed(0)} (${rsiZone})${divergence ? `، ${divergence}` : ""}. التقلب: ${regime}. ${planTxt}`;

  return {
    pair, tf, price, atr, decimals,
    bias: { dir: biasDir, score, label: biasLabel },
    timeframes,
    structure: { event, lastHigh, lastLow, phase },
    momentum: { rsi, rsiZone, macd: main.macd, divergence },
    volatility: { atr, atrPct, regime, adr, todayRange, adrUsedPct: adr && todayRange ? Math.round(todayRange / adr * 100) : null },
    resistances, supports, trendlines, plan, primary, alternative, risks, summary,
  };
}

/** Plain-text version for AI prompts and Telegram. */
export function proReportText(r: ProReport): string {
  const f = (v: number) => v.toFixed(r.decimals);
  const L: string[] = [
    `📑 التقرير الفني الاحترافي للمنصة — ${r.pair} ${r.tf}`,
    `• التحيّز: ${r.bias.label} (${r.bias.score >= 0 ? "+" : ""}${r.bias.score})`,
    ...r.timeframes.map(t => `• ${t.role ? `[${t.role}] ` : ""}${t.tf}: ${t.trendLabel} ${t.strength} — ${t.structure}، ${t.ema}، RSI ${t.rsi.toFixed(0)}، ADX ${t.adx.toFixed(0)}، MACD ${t.macd}`),
    `• البنية: ${r.structure.phase} — ${r.structure.event}`,
    `• المقاومات: ${r.resistances.map(l => `${f(l.price)} (${l.kinds.join("/")}${"★".repeat(l.strength)})`).join(" | ") || "—"}`,
    `• الدعوم: ${r.supports.map(l => `${f(l.price)} (${l.kinds.join("/")}${"★".repeat(l.strength)})`).join(" | ") || "—"}`,
    ...r.trendlines.map(t => `• ${t.label}: يمر الآن عند ${f(t.now)} (${t.touches} لمسات${t.broken ? (t.brokeBarsAgo ? `، كُسر قبل ${t.brokeBarsAgo} شمعة` : "، كُسر على الشمعة الأخيرة") : ""})`),
    `• الزخم: RSI ${r.momentum.rsi.toFixed(0)} (${r.momentum.rsiZone})، MACD ${r.momentum.macd}${r.momentum.divergence ? `، ${r.momentum.divergence}` : ""}`,
    `• التقلب: ${r.volatility.regime}، ATR ${f(r.volatility.atr)}${r.volatility.adrUsedPct !== null ? `، قطع ${r.volatility.adrUsedPct}% من المدى اليومي المعتاد` : ""}`,
    `• الخطة: ${r.plan.action === "WAIT" ? "انتظار" : r.plan.action === "BUY" ? (r.plan.pending ? "شراء معلّق" : "شراء") : (r.plan.pending ? "بيع معلّق" : "بيع")} (تقييم ${r.plan.grade}، تلاقي ${r.plan.confluence}%) — ${r.plan.entryLabel}`,
  ];
  if (r.plan.blockers.length) L.push(`  ⛔ ${r.plan.blockers.join("؛ ")}`);
  if (r.plan.sl !== null) L.push(`  وقف ${f(r.plan.sl)} | ${r.plan.tps.map(t => `${t.label.split(" — ")[0]} ${f(t.price)} (${t.rr.toFixed(1)}R)`).join(" | ")} | ${r.plan.invalidation}`);
  if (r.plan.pros.length) L.push(`  ✅ مع: ${r.plan.pros.join("؛ ")}`);
  if (r.plan.cons.length) L.push(`  ⚠️ ضد: ${r.plan.cons.join("؛ ")}`);
  if (r.primary) L.push(`• ${r.primary.title}: ${r.primary.trigger} → ${r.primary.targets}`);
  if (r.alternative) L.push(`• ${r.alternative.title}: ${r.alternative.trigger} → ${r.alternative.targets}`);
  if (r.risks.length) L.push(`• مخاطر: ${r.risks.join("؛ ")}`);
  return L.join("\n");
}

/** Adjacent frames for the top-down read (TwelveData interval names). */
export const ADJACENT_TF: Record<string, { higher: string | null; lower: string | null }> = {
  "1min": { higher: "5min", lower: null },
  "5min": { higher: "15min", lower: "1min" },
  "15min": { higher: "1h", lower: "5min" },
  "30min": { higher: "1h", lower: "5min" },
  "1h": { higher: "4h", lower: "15min" },
  "4h": { higher: "1day", lower: "1h" },
  "1day": { higher: "1week", lower: "4h" },
};
export const TF_LABEL: Record<string, string> = { "1min": "1m", "5min": "5m", "15min": "15m", "30min": "30m", "1h": "1h", "4h": "4h", "1day": "1D", "1week": "1W" };
