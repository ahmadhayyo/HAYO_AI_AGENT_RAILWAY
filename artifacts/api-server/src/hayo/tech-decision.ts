/**
 * ONE final technical decision for the web page (with / without AI), the quick
 * scan and the Telegram bot (council decision 20261201-1816).
 *
 *  • If a CALIBRATED evidence model is active for this timeframe (it passed the
 *    out-of-sample gate in tech-calib.ts), the decision comes from it: a real,
 *    measured probability that price is higher after H candles, compared with
 *    the break-even. Hard gates (bad data, news window, extreme volatility)
 *    still turn it into HOLD.
 *  • Otherwise the unified rule-based verdict (tech-verdict.ts) decides, and its
 *    number is labelled for what it is: evidence agreement, NOT a win rate.
 *
 * The evidence context (trend, stretch, liquidity levels/sweep, exhaustion,
 * session/volatility) is always returned so the page can explain the decision
 * in five plain families instead of 16 overlapping strategies.
 */
import type { TechVerdict } from "./tech-verdict";
import { evidenceContext, type EvBar, type EvidenceContext } from "./evidence";
import { activeCalibrations, calibratedProb, BREAK_EVEN, type TechCalib } from "./tech-calib";

export interface FamilyReading { id: "trend" | "location" | "liquidity" | "momentum" | "timing"; name: string; lean: 1 | -1 | 0; text: string }
export interface CalibratedRead { H: number; pUp: number; dir: "BUY" | "SELL" | "HOLD"; prob: number; thr: number;
  oos: { trades: number; wr: number; lo95: number; randomP: number; from: number; to: number } }
export interface TechDecision {
  direction: "BUY" | "SELL" | "HOLD";
  source: "calibrated" | "agreement";
  /** calibrated: measured win probability of the chosen side; agreement: weighted evidence agreement % (NOT a win rate) */
  value: number;
  valueLabel: string;
  H: number | null;
  breakEven: number;
  calibrated: CalibratedRead[];
  families: FamilyReading[];
  context: EvidenceContext | null;
  blockers: string[];
  summary: string;
}

const fx = (v: number | null, d = 5) => (v === null || !isFinite(v) ? "—" : v.toFixed(d));

/** Five plain-language evidence families (descriptive; no fake percentages). */
export function familyReadings(ctx: EvidenceContext | null, v: TechVerdict, dec = 5): FamilyReading[] {
  if (!ctx) return [];
  const up = (b: boolean): 1 | -1 => (b ? 1 : -1);
  const trendLean: 1 | -1 | 0 = ctx.er >= 0.3 || ctx.adx >= 25 ? (ctx.trendDir as 1 | -1 | 0) : 0;
  const trendTxt = trendLean === 0 ? `لا اتجاه واضح (كفاءة ${(ctx.er * 100).toFixed(0)}%، ADX ${ctx.adx.toFixed(0)})`
    : `${trendLean > 0 ? "صاعد" : "هابط"} — كفاءة الحركة ${(ctx.er * 100).toFixed(0)}%، ADX ${ctx.adx.toFixed(0)}${ctx.htf ? `، الإطار الأعلى ${ctx.htf > 0 ? "صاعد" : "هابط"}` : ""}`;
  const st = ctx.stretchAtr;
  const locLean: 1 | -1 | 0 = Math.abs(st) >= 1.5 ? up(st < 0) : 0;            // far from value → pull back toward it
  const locTxt = `السعر ${Math.abs(st).toFixed(1)} ATR ${st >= 0 ? "فوق" : "تحت"} متوسطه (EMA20)${Math.abs(st) >= 1.5 ? " — ممتد" : ""}`;
  const lvl: string[] = [];
  if (ctx.pdh !== null) lvl.push(`قمة/قاع أمس ${fx(ctx.pdh, dec)} / ${fx(ctx.pdl, dec)}`);
  if (ctx.asianHigh !== null) lvl.push(`نطاق آسيا ${fx(ctx.asianHigh, dec)} / ${fx(ctx.asianLow, dec)}`);
  const liqTxt = ctx.sweep === 1 ? `كنس سيولة أسفل مستوى ثم عودة فوقه (إشارة ارتداد صعودي) — ${lvl.join(" | ")}`
    : ctx.sweep === -1 ? `كنس سيولة أعلى مستوى ثم عودة تحته (إشارة ارتداد هبوطي) — ${lvl.join(" | ")}`
    : `لا كنس حديث — ${lvl.join(" | ") || "لا مستويات يومية بعد"}`;
  const momLean: 1 | -1 | 0 = ctx.rsi2 >= 90 ? -1 : ctx.rsi2 <= 10 ? 1 : 0;
  const momTxt = `RSI(2) ${ctx.rsi2.toFixed(0)}${momLean ? (momLean < 0 ? " — إنهاك شرائي" : " — إنهاك بيعي") : ""}، إغلاق ${ctx.clv >= 0.5 ? "قرب القمة" : ctx.clv <= -0.5 ? "قرب القاع" : "وسط الشمعة"}`;
  const timTxt = `${ctx.session}${ctx.killzone ? " (ساعة نشاط عالية)" : ""} — التقلب عند المئين ${(ctx.atrPct * 100).toFixed(0)}${ctx.atrPct < 0.2 ? " (هادئ جداً)" : ctx.atrPct > 0.9 ? " (مرتفع جداً)" : ""}`;
  return [
    { id: "trend", name: "الاتجاه", lean: trendLean, text: trendTxt },
    { id: "location", name: "الموقع والتمدد", lean: locLean, text: locTxt },
    { id: "liquidity", name: "السيولة والمستويات", lean: ctx.sweep, text: liqTxt },
    { id: "momentum", name: "الزخم والإنهاك", lean: momLean, text: momTxt },
    { id: "timing", name: "التوقيت والتقلب", lean: 0, text: timTxt },
  ];
}

export function decide(inp: {
  tf: string;                         // "1m" | "5m" | "15m" | "30m" | "1h" | …
  bars: EvBar[];                      // CLOSED candles, oldest first, t = open time (ms)
  barMs: number;
  htfDir: 1 | -1 | 0;
  verdict: TechVerdict;               // unified rule-based verdict (already computed)
  hardGates: string[];                // facts that forbid any trade now (data, news, extreme volatility, cost)
  decimals?: number;
  preferH?: number;                   // e.g. the bot's binary expiry
}): TechDecision {
  const htf = new Array(inp.bars.length).fill(inp.htfDir);
  const { x, ctx } = evidenceContext(inp.bars, htf, inp.barMs);
  const families = familyReadings(ctx, inp.verdict, inp.decimals ?? 5);
  const calibrated: CalibratedRead[] = [];
  if (x) for (const c of activeCalibrations(inp.tf)) {
    const pUp = calibratedProb(c, x);
    const dir = pUp >= c.thr ? "BUY" : pUp <= 1 - c.thr ? "SELL" : "HOLD";
    calibrated.push({ H: c.H, pUp, dir, prob: dir === "SELL" ? 1 - pUp : pUp, thr: c.thr,
      oos: { trades: c.oos.trades, wr: c.oos.wr, lo95: c.oos.lo95, randomP: c.oos.randomP, from: c.oos.from, to: c.oos.to } });
  }
  const blockers = [...inp.hardGates];
  if (calibrated.length) {
    const pick = (inp.preferH !== undefined ? calibrated.find(c => c.H === inp.preferH) : undefined)
      ?? calibrated.slice().sort((a, b) => Math.abs(b.pUp - 0.5) - Math.abs(a.pUp - 0.5))[0];
    const direction = blockers.length ? "HOLD" : pick.dir;
    const value = Math.round(Math.max(pick.pUp, 1 - pick.pUp) * 100);
    return {
      direction, source: "calibrated", value, H: pick.H, breakEven: BREAK_EVEN, calibrated, families, context: ctx, blockers,
      valueLabel: `احتمال فوز مُقاس ${value}% لمدة ${pick.H} شمعة (التعادل ${(BREAK_EVEN * 100).toFixed(1)}%) — مُختبر على ${pick.oos.trades} صفقة خارج العينة`,
      summary: direction === "HOLD" ? (blockers[0] ?? `الاحتمال ${value}% أقل من عتبة الدخول ${(pick.thr * 100).toFixed(0)}%`)
        : `${direction === "BUY" ? "شراء" : "بيع"} — نموذج مُعايَر على بيانات حقيقية`,
    };
  }
  const v = inp.verdict;
  const direction = blockers.length ? "HOLD" : v.direction;
  return {
    direction, source: "agreement", value: v.agreement, H: null, breakEven: BREAK_EVEN, calibrated, families, context: ctx,
    blockers: [...blockers, ...v.blockers],
    valueLabel: `توافق الأدلة ${v.agreement}% — ليست نسبة فوز (النموذج لم يُعايَر بعد على بيانات حقيقية لهذا الفريم)`,
    summary: direction === "HOLD" ? (v.blockers[0] ?? blockers[0] ?? "لا توافق كافٍ") : `${direction === "BUY" ? "شراء" : "بيع"} — قواعد فنية غير مُعايَرة`,
  };
}
