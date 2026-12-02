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
  tf: string; trend: Dir; trendLabel: string; strength: "قوي" | "متوسط" | "ضعيف";
  ema: string; structure: string; rsi: number; adx: number; macd: "صاعد" | "هابط" | "محايد"; note: string;
}
export interface Level { price: number; kinds: string[]; strength: 1 | 2 | 3; distAtr: number }
export interface TradePlan {
  action: "BUY" | "SELL" | "WAIT";
  entryType: "market" | "pullback" | "breakout" | "range" | "none";
  entryLabel: string;
  entryFrom: number | null; entryTo: number | null;
  sl: number | null;
  tps: { price: number; rr: number; label: string }[];
  invalidation: string;
  grade: "A" | "B" | "C" | "—";
  confluence: number;                     // % of the counted factors that support the plan
  pros: string[]; cons: string[];
  blockers: string[];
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
  htf: { tf: string; bars: EvBar[] }[];           // higher timeframes, highest LAST
  price: number;                                  // live price
  news?: { danger: boolean; caution: boolean; label: string };
  poorData?: string | null;
  market24x7?: boolean;
  now?: number;
}): ProReport {
  const { pair, tf, bars: b, price, decimals } = inp;
  const f = (v: number) => v.toFixed(decimals);
  const atrS = atrSeries(b), atr = last(atrS) || Math.abs(price) * 0.001;
  const main = readTimeframe(tf, b)!;
  const highers = inp.htf.map(h => readTimeframe(h.tf, h.bars)).filter((x): x is TfRead => !!x);
  const timeframes = [...highers.slice().reverse(), main];          // highest first

  // ── Structure events on the selected timeframe ─────────────────────
  const { hi, lo } = swings(b);
  const lastHigh = hi.length ? last(hi).p : null, lastLow = lo.length ? last(lo).p : null;
  let event = "لا كسر بنية حديث", evDir: Dir = 0;
  {
    // the most recent close beyond the last confirmed swing high / low
    const c = b.map(x => x.close);
    const H = hi.length ? last(hi) : null, L = lo.length ? last(lo) : null;
    let upAt = -1, dnAt = -1;
    if (H) for (let i = H.i + 1; i < b.length; i++) if (c[i] > H.p) { upAt = i; break; }
    if (L) for (let i = L.i + 1; i < b.length; i++) if (c[i] < L.p) { dnAt = i; break; }
    const recent = (i: number) => i >= 0 && b.length - 1 - i <= 20;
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
  inp.htf.forEach((h, j) => addSw(h.bars, 2 + j, h.tf));
  // prior FX day / week high-low, daily classic pivots
  {
    const src = [b, ...inp.htf.map(h => h.bars)].find(bb => bb.length > 2 && (bb[1].t - bb[0].t) < 86_400_000 && bb.length * (bb[1].t - bb[0].t) > 10 * 86_400_000) ?? b;
    const days = new Map<number, { h: number; l: number; c: number }>();
    for (const x of src) { const d = fxDay(x.t), e = days.get(d); if (e) { e.h = Math.max(e.h, x.high); e.l = Math.min(e.l, x.low); e.c = x.close; } else days.set(d, { h: x.high, l: x.low, c: x.close }); }
    const keys = [...days.keys()].sort((a, c) => a - c);
    if (keys.length >= 2) {
      const pd = days.get(keys[keys.length - 2])!;
      cand.push({ p: pd.h, w: 2, k: "قمة الأمس" }, { p: pd.l, w: 2, k: "قاع الأمس" });
      const P = (pd.h + pd.l + pd.c) / 3;
      cand.push({ p: P, w: 1, k: "Pivot اليومي" }, { p: 2 * P - pd.l, w: 1, k: "R1" }, { p: 2 * P - pd.h, w: 1, k: "S1" },
        { p: P + (pd.h - pd.l), w: 1, k: "R2" }, { p: P - (pd.h - pd.l), w: 1, k: "S2" });
      const wk = (d: number) => Math.floor((d - 4) / 7);
      const curW = wk(last(keys)), prevW = keys.filter(d => wk(d) === curW - 1);
      if (prevW.length >= 3) {
        cand.push({ p: Math.max(...prevW.map(d => days.get(d)!.h)), w: 3, k: "قمة الأسبوع الماضي" },
          { p: Math.min(...prevW.map(d => days.get(d)!.l)), w: 3, k: "قاع الأسبوع الماضي" });
      }
    }
  }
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
  const resistances = zones.filter(z => z.p > price + 0.1 * atr && z.w >= 1).sort((a, c) => a.p - c.p).slice(0, 5).map(toLevel);
  const supports = zones.filter(z => z.p < price - 0.1 * atr && z.w >= 1).sort((a, c) => c.p - a.p).slice(0, 5).map(toLevel);

  // ── Bias (top-down) ────────────────────────────────────────────────
  const wts = highers.length >= 2 ? [0.3, 0.3] : highers.length === 1 ? [0.4] : [];
  let score = 0;
  highers.forEach((h, j) => { score += (wts[wts.length - 1 - j] ?? 0) * h.trend; });   // highers: [htf1, htf2]
  score += (highers.length ? 0.25 : 0.7) * main.trend + 0.15 * evDir;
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
    const near = against[0];
    let entryType: TradePlan["entryType"] = "market", entry = price, entryFrom = price, entryTo = price;
    let entryLabel = `دخول من السعر الحالي ${f(price)}`;
    if (near && near.distAtr < 0.4) {
      entryType = "breakout";
      entry = near.price + d * 0.15 * atr; entryFrom = entry; entryTo = entry + d * 0.2 * atr;
      entryLabel = `${d === 1 ? "شراء" : "بيع"} عند ${d === 1 ? "اختراق وإغلاق فوق" : "كسر وإغلاق تحت"} ${f(near.price)} (${near.kinds[0]}) — دخول قرب ${f(entry)}`;
    } else if (d * stretch > 1.2) {
      entryType = "pullback";
      const zoneP = favor[0] && Math.abs(favor[0].price - price) <= 2.5 * atr ? (d === 1 ? Math.max(favor[0].price, e20 - 0.2 * atr) : Math.min(favor[0].price, e20 + 0.2 * atr)) : e20;
      entry = zoneP; entryFrom = zoneP; entryTo = zoneP + d * 0.3 * atr;
      entryLabel = `السعر ممتد ${Math.abs(stretch).toFixed(1)} ATR عن متوسطه — انتظر ارتداداً إلى منطقة ${f(Math.min(entryFrom, entryTo))}–${f(Math.max(entryFrom, entryTo))}`;
    }
    // structural stop: beyond the nearest level / swing behind the entry
    const behind = favor.filter(l => d * (entry - l.price) > 0.3 * atr)[0];
    const swing = d === 1 ? lo.filter(s => s.p < entry - 0.3 * atr).slice(-1)[0]?.p : hi.filter(s => s.p > entry + 0.3 * atr).slice(-1)[0]?.p;
    const struct = behind ? behind.price : swing;
    let sl = struct !== undefined ? struct - d * 0.25 * atr : entry - d * 1.5 * atr;
    let dist = d * (entry - sl);
    if (dist < 0.8 * atr) sl = entry - d * 0.8 * atr;
    if (dist > 3 * atr) sl = entry - d * 2 * atr;
    dist = d * (entry - sl);
    // targets on real levels ahead, at least 1R / 1.8R / 2.8R
    const ahead = against.filter(l => d * (l.price - entry) > 0.3 * atr).map(l => l.price);
    const pick = (minR: number, after: number) => {
      const lv = ahead.find(p => d * (p - entry) >= minR * dist && d * (p - after) > 0.3 * atr);
      return lv ?? entry + d * Math.max(minR, d * (after - entry) / dist + 0.8) * dist;
    };
    const tp1 = pick(1, entry), tp2 = pick(1.8, tp1), tp3 = pick(2.8, tp2);
    const rr = (p: number) => d * (p - entry) / dist;
    const lbl = (p: number) => ahead.some(a => Math.abs(a - p) < 1e-12) ? (against.find(l => Math.abs(l.price - p) < 1e-12)?.kinds[0] ?? "مستوى") : "امتداد بالـ R";
    const tps = [tp1, tp2, tp3].map((p, k) => ({ price: p, rr: rr(p), label: `TP${k + 1} — ${lbl(p)}` }));
    // confluence
    const pros: string[] = [], cons: string[] = [];
    const nm = (x: TfRead) => `الإطار ${x.tf}`;
    for (const h of highers) (h.trend === d ? pros : h.trend === -d ? cons : []).push(`${nm(h)} ${h.trendLabel} (${h.structure})`);
    if (main.trend === d) pros.push(`الإطار الحالي ${tf} ${main.trendLabel} ${main.strength}`); else if (main.trend === -d) cons.push(`الإطار الحالي ${tf} ${main.trendLabel}`);
    if (evDir === d) pros.push(event); else if (evDir === -d) cons.push(event);
    if (d === 1 ? rsi >= 50 && rsi < 70 : rsi <= 50 && rsi > 30) pros.push(`RSI ${rsi.toFixed(0)} — ${rsiZone}`);
    if (d === 1 ? rsi >= 72 : rsi <= 28) cons.push(`RSI ${rsi.toFixed(0)} — ${rsiZone}`);
    if (main.macd === (d === 1 ? "صاعد" : "هابط")) pros.push(`MACD ${main.macd}`); else if (main.macd === (d === 1 ? "هابط" : "صاعد")) cons.push(`MACD ${main.macd}`);
    if (divergence) (divergence.includes(d === 1 ? "صاعد" : "هابط") ? pros : cons).push(divergence);
    if (favor[0] && favor[0].distAtr <= 1 && entryType !== "breakout") pros.push(`السعر قرب ${d === 1 ? "دعم" : "مقاومة"} ${f(favor[0].price)} (${favor[0].kinds.join("، ")})`);
    if (near && near.distAtr < 0.6 && entryType !== "breakout") cons.push(`${d === 1 ? "مقاومة" : "دعم"} قريب جداً ${f(near.price)} (${near.kinds[0]})`);
    if (entryType === "breakout") pros.push(`اختراق ${near.kinds[0]} يفتح المجال نحو ${f(tp1)}`);
    if (d * stretch > 2.2) cons.push(`السعر ممتد ${Math.abs(stretch).toFixed(1)} ATR عن EMA20 — خطر ارتداد`);
    if (tps[1].rr >= 2) pros.push(`عائد:مخاطرة 1:${tps[1].rr.toFixed(1)} حتى TP2`); else if (tps[1].rr < 1.5) cons.push(`عائد:مخاطرة ضعيف 1:${tps[1].rr.toFixed(1)}`);
    if (atrPct < 0.15 || atrPct >= 0.95) cons.push(regime);
    if (lowLiq) cons.push("سيولة منخفضة الآن");
    if (inp.news?.caution) cons.push("خبر عالي التأثير قريب");
    const net = pros.length - cons.length;
    let grade: TradePlan["grade"] = pros.length >= 6 && cons.length <= 1 && tps[1].rr >= 2 ? "A" : pros.length >= 4 && net >= 2 ? "B" : net >= 1 ? "C" : "—";
    // against EVERY higher timeframe → at most a C (counter-trend trade)
    if (highers.length && highers.every(h => h.trend === -d) && (grade === "A" || grade === "B")) { grade = "C"; cons.push("صفقة عكس اتجاه كل الأطر الأعلى — حجم أصغر وأهداف أقرب"); }
    const conf = Math.round(100 * pros.length / Math.max(1, pros.length + cons.length));
    return {
      action: grade === "—" || blockers.length ? "WAIT" : d === 1 ? "BUY" : "SELL",
      entryType, entryLabel, entryFrom, entryTo, sl, tps,
      invalidation: `${d === 1 ? "إغلاق تحت" : "إغلاق فوق"} ${f(sl)} يلغي السيناريو`,
      grade, confluence: conf, pros, cons, blockers: [...blockers],
    };
  };

  let plan: TradePlan;
  let primary: Scenario | null = null, alternative: Scenario | null = null;
  if (biasDir !== "NEUTRAL") {
    const d: 1 | -1 = biasDir === "BUY" ? 1 : -1;
    plan = mkPlan(d);
    if (plan.action === "WAIT" && !blockers.length) plan.entryLabel = `لا تلاقٍ كافٍ للدخول الآن — ${plan.cons[0] ?? "انتظر تأكيداً"}`;
    primary = { dir: biasDir, title: `السيناريو المرجّح: ${d === 1 ? "صعود" : "هبوط"}`, trigger: plan.entryLabel,
      targets: plan.tps.map(t => `${f(t.price)} (${t.rr.toFixed(1)}R)`).join(" ← "), invalidation: plan.invalidation };
    const key = d === 1 ? supports[0] : resistances[0];
    const next = d === 1 ? supports[1] : resistances[1];
    if (key) alternative = { dir: d === 1 ? "SELL" : "BUY", title: `السيناريو البديل: ${d === 1 ? "هبوط" : "صعود"}`,
      trigger: `${d === 1 ? "كسر وإغلاق تحت" : "اختراق وإغلاق فوق"} ${f(key.price)} (${key.kinds[0]})`,
      targets: next ? `${f(next.price)} (${next.kinds[0]})` : `${f(key.price - d * 1.5 * atr)}`,
      invalidation: `عودة ${d === 1 ? "فوق" : "تحت"} ${f(key.price)}` };
  } else {
    // range: buy the floor / sell the ceiling, no trade in the middle
    const s = supports[0], r = resistances[0];
    const buy = mkPlan(1), sell = mkPlan(-1);
    const nearS = s && s.distAtr <= 0.8, nearR = r && r.distAtr <= 0.8;
    plan = nearS && !nearR ? { ...buy, entryType: "range", entryLabel: `التحيّز مختلط بين الأطر والسعر عند دعم ${f(s.price)} — شراء من الدعم`, action: buy.action }
      : nearR && !nearS ? { ...sell, entryType: "range", entryLabel: `التحيّز مختلط بين الأطر والسعر عند مقاومة ${f(r.price)} — بيع من المقاومة`, action: sell.action }
      : { ...buy, action: "WAIT", entryType: "none", grade: "—", entryFrom: null, entryTo: null, sl: null, tps: [],
          entryLabel: s && r ? `التحيّز مختلط والسعر بين ${f(s.price)} و${f(r.price)} — انتظر وصوله إلى أحد المستويين` : "لا تحيّز واضح — انتظر",
          pros: [], cons: ["لا تحيّز واضح على الأطر"], invalidation: "—" };
    if (s) primary = { dir: "BUY", title: "سيناريو الشراء من الدعم", trigger: `ارتداد من ${f(s.price)} (${s.kinds[0]})`, targets: r ? f(r.price) : "—", invalidation: `إغلاق تحت ${f(s.price - 0.3 * atr)}` };
    if (r) alternative = { dir: "SELL", title: "سيناريو البيع من المقاومة", trigger: `ارتداد من ${f(r.price)} (${r.kinds[0]})`, targets: s ? f(s.price) : "—", invalidation: `إغلاق فوق ${f(r.price + 0.3 * atr)}` };
  }

  // ── Executive summary ──────────────────────────────────────────────
  const tfTxt = timeframes.map(t => `${t.tf} ${t.trendLabel}`).join("، ");
  const lvTxt = [resistances[0] && `أقرب مقاومة ${f(resistances[0].price)} (${resistances[0].kinds[0]})`, supports[0] && `أقرب دعم ${f(supports[0].price)} (${supports[0].kinds[0]})`].filter(Boolean).join(" و");
  const planTxt = plan.action === "WAIT"
    ? `التوصية: انتظار — ${plan.blockers[0] ?? plan.entryLabel}.`
    : `التوصية: ${plan.action === "BUY" ? "شراء" : "بيع"} (تقييم ${plan.grade}) — ${plan.entryLabel}، وقف ${f(plan.sl!)}، أهداف ${plan.tps.map(t => f(t.price)).join(" / ")}. ${plan.invalidation}.`;
  const summary = `${pair} على ${tf}: التحيّز العام ${biasLabel} (${tfTxt}). المرحلة الحالية: ${phase}؛ ${event}. ${lvTxt ? lvTxt + "." : ""} الزخم: RSI ${rsi.toFixed(0)} (${rsiZone})${divergence ? `، ${divergence}` : ""}. التقلب: ${regime}. ${planTxt}`;

  return {
    pair, tf, price, atr, decimals,
    bias: { dir: biasDir, score, label: biasLabel },
    timeframes,
    structure: { event, lastHigh, lastLow, phase },
    momentum: { rsi, rsiZone, macd: main.macd, divergence },
    volatility: { atr, atrPct, regime, adr, todayRange, adrUsedPct: adr && todayRange ? Math.round(todayRange / adr * 100) : null },
    resistances, supports, plan, primary, alternative, risks, summary,
  };
}

/** Plain-text version for AI prompts and Telegram. */
export function proReportText(r: ProReport): string {
  const f = (v: number) => v.toFixed(r.decimals);
  const L: string[] = [
    `📑 التقرير الفني الاحترافي للمنصة — ${r.pair} ${r.tf}`,
    `• التحيّز: ${r.bias.label} (${r.bias.score >= 0 ? "+" : ""}${r.bias.score})`,
    ...r.timeframes.map(t => `• ${t.tf}: ${t.trendLabel} ${t.strength} — ${t.structure}، ${t.ema}، RSI ${t.rsi.toFixed(0)}، ADX ${t.adx.toFixed(0)}، MACD ${t.macd}`),
    `• البنية: ${r.structure.phase} — ${r.structure.event}`,
    `• المقاومات: ${r.resistances.map(l => `${f(l.price)} (${l.kinds.join("/")}${"★".repeat(l.strength)})`).join(" | ") || "—"}`,
    `• الدعوم: ${r.supports.map(l => `${f(l.price)} (${l.kinds.join("/")}${"★".repeat(l.strength)})`).join(" | ") || "—"}`,
    `• الزخم: RSI ${r.momentum.rsi.toFixed(0)} (${r.momentum.rsiZone})، MACD ${r.momentum.macd}${r.momentum.divergence ? `، ${r.momentum.divergence}` : ""}`,
    `• التقلب: ${r.volatility.regime}، ATR ${f(r.volatility.atr)}${r.volatility.adrUsedPct !== null ? `، قطع ${r.volatility.adrUsedPct}% من المدى اليومي المعتاد` : ""}`,
    `• الخطة: ${r.plan.action === "WAIT" ? "انتظار" : r.plan.action === "BUY" ? "شراء" : "بيع"} (تقييم ${r.plan.grade}، تلاقي ${r.plan.confluence}%) — ${r.plan.entryLabel}`,
  ];
  if (r.plan.sl !== null) L.push(`  وقف ${f(r.plan.sl)} | ${r.plan.tps.map(t => `${t.label.split(" — ")[0]} ${f(t.price)} (${t.rr.toFixed(1)}R)`).join(" | ")} | ${r.plan.invalidation}`);
  if (r.plan.pros.length) L.push(`  ✅ مع: ${r.plan.pros.join("؛ ")}`);
  if (r.plan.cons.length) L.push(`  ⚠️ ضد: ${r.plan.cons.join("؛ ")}`);
  if (r.primary) L.push(`• ${r.primary.title}: ${r.primary.trigger} → ${r.primary.targets}`);
  if (r.alternative) L.push(`• ${r.alternative.title}: ${r.alternative.trigger} → ${r.alternative.targets}`);
  if (r.risks.length) L.push(`• مخاطر: ${r.risks.join("؛ ")}`);
  return L.join("\n");
}
