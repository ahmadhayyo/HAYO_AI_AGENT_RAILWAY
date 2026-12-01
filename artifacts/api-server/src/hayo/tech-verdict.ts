/**
 * Technical verdict — ONE decision function for the bot and the web page, built
 * from the 16 strategies and 4 filters of market-analysis.ts.
 *
 * 1. Evidence families. Strategies are either trend-continuation (trend
 *    following, structure, MACD, momentum, breakout, pullback/fib, POC) or
 *    reversal (RSI/Stochastic extremes, mean reversion, S/R & pivot bounces,
 *    divergence, candle patterns). Summing them blindly double-counts the many
 *    trend indicators and lets the two families cancel each other.
 * 2. Market regime (ADX). Trending (ADX ≥ 25): continuation counts fully; a
 *    reversal signal counts only as a pullback WITH the trend (+DI/−DI side),
 *    and fading the trend is heavily discounted. Ranging (ADX < 18): reversal
 *    counts fully, continuation is halved. In between: both count.
 * 3. Agreement = share of the regime-weighted evidence on the dominant side.
 *    A direction needs ≥ 4 agreeing strategies and agreement ≥ the threshold.
 * 4. Gates (facts, not votes) turn any verdict into HOLD: unusable data, a
 *    high-impact news window, extreme volatility, outside the main FX sessions,
 *    the RSI filter rejecting the side, and trading against the main trend
 *    (SMA200) or against the higher timeframe.
 *
 * "Agreement 70%" means 70% of the weighted evidence points one way — it is
 * NOT a 70% win rate; the journal measures that.
 */
export interface VerdictStrategy { id: string; name?: string; signal: "BUY" | "SELL" | "NEUTRAL"; strength: number }
export interface VerdictFilter { id: string; passed: boolean; allowsBuy: boolean; allowsSell: boolean }
export interface VerdictInput {
  strategies: VerdictStrategy[];
  filters: VerdictFilter[];
  adx?: { adx: number; pdi: number; mdi: number } | null;
  htfDir?: 1 | -1 | 0;                // higher-timeframe trend (0 = flat/unknown)
  newsDanger?: string | null;         // high-impact event inside the danger window
  poorData?: string | null;           // data-quality problem
  minAgreement?: number;              // % (default 70)
}
export interface TechVerdict {
  direction: "BUY" | "SELL" | "HOLD";
  lean: "BUY" | "SELL" | "NEUTRAL";   // weighted side before any gate (for AI confirmation)
  agreement: number;                  // % of weighted evidence on the lean side
  agreeing: number;                   // strategies on the lean side
  opposing: number;                   // strategies on the other side
  regime: "trend-up" | "trend-down" | "range" | "mixed";
  reasons: string[];
  gates: string[];                    // facts that forbid ANY trade now (also applied to AI decisions)
  evidence: string[];                 // not enough technical agreement (technical-only decisions)
  blockers: string[];                 // gates + evidence
}

export const MIN_AGREEING_STRATEGIES = 4;
export const DEFAULT_MIN_AGREEMENT = 70;

const CONTINUATION = new Set(["trend_following", "breakout", "macd_crossover", "swing", "adx_trend", "market_structure", "fibonacci", "momentum_roc", "poc"]);

export function technicalVerdict(inp: VerdictInput): TechVerdict {
  const minAgreement = inp.minAgreement ?? DEFAULT_MIN_AGREEMENT;
  const adx = inp.adx && isFinite(inp.adx.adx) ? inp.adx : null;
  const trendDir = adx ? (adx.pdi > adx.mdi ? 1 : adx.mdi > adx.pdi ? -1 : 0) : 0;
  const regime: TechVerdict["regime"] = !adx ? "mixed" : adx.adx >= 25 ? (trendDir >= 0 ? "trend-up" : "trend-down") : adx.adx < 18 ? "range" : "mixed";

  const weightOf = (s: VerdictStrategy): number => {
    const cont = CONTINUATION.has(s.id), side = s.signal === "BUY" ? 1 : -1;
    if (regime === "trend-up" || regime === "trend-down") {
      if (cont) return 1;
      return side === trendDir ? 1 : 0.3;            // buy-the-dip yes, fade-the-trend no
    }
    if (regime === "range") return cont ? 0.5 : 1;
    return 1;
  };
  let buyW = 0, sellW = 0, buys = 0, sells = 0;
  for (const s of inp.strategies) {
    if (s.signal === "NEUTRAL") continue;
    const w = weightOf(s) * Math.max(0, Math.min(100, s.strength)) / 100;
    if (s.signal === "BUY") { buyW += w; buys++; } else { sellW += w; sells++; }
  }
  const total = buyW + sellW;
  const lean: TechVerdict["lean"] = total <= 0 || buyW === sellW ? "NEUTRAL" : buyW > sellW ? "BUY" : "SELL";
  const agreement = total > 0 ? Math.round(100 * Math.max(buyW, sellW) / total) : 0;
  const agreeing = lean === "BUY" ? buys : lean === "SELL" ? sells : 0;
  const opposing = lean === "BUY" ? sells : lean === "SELL" ? buys : 0;

  const regimeText = regime === "trend-up" ? `ترند صاعد (ADX ${adx!.adx.toFixed(0)})` : regime === "trend-down" ? `ترند هابط (ADX ${adx!.adx.toFixed(0)})`
    : regime === "range" ? `سوق عرضي (ADX ${adx!.adx.toFixed(0)})` : adx ? `سوق مختلط (ADX ${adx.adx.toFixed(0)})` : "حالة السوق غير معروفة";
  const reasons = [
    `حالة السوق: ${regimeText}`,
    `الاستراتيجيات: ${buys}🟢 / ${sells}🔴 — التطابق الموزون ${agreement}%${lean === "NEUTRAL" ? "" : ` لصالح ${lean === "BUY" ? "الشراء" : "البيع"}`}`,
  ];
  const gates: string[] = [], evidence: string[] = [];
  if (inp.poorData) gates.push(`بيانات السوق غير صالحة (${inp.poorData})`);
  if (inp.newsDanger) gates.push(`خبر عالي التأثير: ${inp.newsDanger}`);
  const f = (id: string) => inp.filters.find(x => x.id === id);
  const vol = f("volatility_filter"), ses = f("session_filter"), rsi = f("rsi_filter"), trend = f("trend_filter");
  if (vol && !vol.passed) gates.push("فلتر التقلب: تقلب مفرط");
  if (ses && !ses.passed) gates.push("فلتر الجلسة: خارج جلسات التداول الرئيسية");

  if (lean === "NEUTRAL") evidence.push("لا اتجاه غالب بين الاستراتيجيات");
  else {
    const side = lean === "BUY" ? 1 : -1, word = lean === "BUY" ? "الشراء" : "البيع";
    if (agreeing < MIN_AGREEING_STRATEGIES) evidence.push(`${agreeing} استراتيجيات فقط تؤيد ${word} (الحد الأدنى ${MIN_AGREEING_STRATEGIES})`);
    if (agreement < minAgreement) evidence.push(`التطابق ${agreement}% أقل من ${minAgreement}%`);
    if (rsi && !(lean === "BUY" ? rsi.allowsBuy : rsi.allowsSell)) gates.push(`فلتر RSI يرفض ${word}`);
    if (trend && !(lean === "BUY" ? trend.allowsBuy : trend.allowsSell)) gates.push(`${word} عكس الاتجاه الرئيسي (SMA200)`);
    if (inp.htfDir && inp.htfDir === -side) gates.push(`${word} عكس اتجاه الإطار الأعلى`);
    if (inp.htfDir === side) reasons.push(`الإطار الأعلى يؤكد ${word} ✅`);
    if (trend && (lean === "BUY" ? trend.allowsBuy : trend.allowsSell)) reasons.push(`مع الاتجاه الرئيسي ✅`);
  }
  const blockers = [...gates, ...evidence];
  return { direction: blockers.length ? "HOLD" : (lean as "BUY" | "SELL"), lean, agreement, agreeing, opposing, regime, reasons, gates, evidence, blockers };
}

/**
 * Gates for an AI decision: the same facts, checked against the AI's side, plus
 * "the AI must not contradict the technical evidence" (AI confirms, it does
 * not decide alone). Returns the reasons to turn the AI's decision into HOLD.
 */
export function aiDecisionGates(v: TechVerdict, aiDir: "BUY" | "SELL", inp: VerdictInput): string[] {
  const side = aiDir === "BUY" ? 1 : -1, word = aiDir === "BUY" ? "الشراء" : "البيع";
  const out: string[] = [];
  if (inp.poorData) out.push(`بيانات السوق غير صالحة (${inp.poorData})`);
  if (inp.newsDanger) out.push(`خبر عالي التأثير: ${inp.newsDanger}`);
  const f = (id: string) => inp.filters.find(x => x.id === id);
  const vol = f("volatility_filter"), ses = f("session_filter"), rsi = f("rsi_filter"), trend = f("trend_filter");
  if (vol && !vol.passed) out.push("فلتر التقلب: تقلب مفرط");
  if (ses && !ses.passed) out.push("فلتر الجلسة: خارج جلسات التداول الرئيسية");
  if (rsi && !(aiDir === "BUY" ? rsi.allowsBuy : rsi.allowsSell)) out.push(`فلتر RSI يرفض ${word}`);
  if (trend && !(aiDir === "BUY" ? trend.allowsBuy : trend.allowsSell)) out.push(`${word} عكس الاتجاه الرئيسي (SMA200)`);
  if (inp.htfDir && inp.htfDir === -side) out.push(`${word} عكس اتجاه الإطار الأعلى`);
  if (v.lean !== aiDir) out.push(v.lean === "NEUTRAL"
    ? `قرار AI (${word}) بلا تأكيد من التحليل الفني — لا اتجاه فني غالب`
    : `قرار AI (${word}) يخالف التحليل الفني (الميل الفني ${v.lean === "BUY" ? "شراء" : "بيع"} ${v.agreement}%)`);
  return out;
}
