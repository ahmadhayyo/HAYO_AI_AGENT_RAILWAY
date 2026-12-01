/**
 * ONE final technical decision for the web page (with / without AI), the quick
 * scan and the Telegram bot (council decision 20261201-1816). FOREX: a trade
 * is a stop / target in ATR from the entry, measured in R after spread.
 *
 *  • If a CALIBRATED forex model is active for this timeframe (it passed the
 *    out-of-sample gate in tech-calib.ts), the decision comes from it: the
 *    side with the higher expected R, its stop/target profile, and its MEASURED
 *    out-of-sample mean R. Hard gates (bad data, news window, extreme
 *    volatility, cost) still turn it into HOLD.
 *  • Otherwise the unified rule-based verdict (tech-verdict.ts) decides with the
 *    default 1.5/2.5 ATR levels, and its number is labelled for what it is:
 *    evidence agreement, NOT a win rate and NOT a measured result.
 *  • Binary mode (the bot's binary-options analysis) never uses the forex models.
 *
 * The evidence context (trend, stretch, liquidity levels/sweep, exhaustion,
 * session/volatility) is always returned so the page can explain the decision
 * in five plain families instead of 16 overlapping strategies.
 */
import type { TechVerdict } from "./tech-verdict";
import { evidenceContext, type EvBar, type EvidenceContext } from "./evidence";
import { activeCalibrations, calibratedSide } from "./tech-calib";
import { DEFAULT_FX_PROFILE, fmtR } from "./fx-sim";

export interface FamilyReading { id: "trend" | "location" | "liquidity" | "momentum" | "timing"; name: string; lean: 1 | -1 | 0; text: string }
export interface CalibratedRead { profile: string; sl: number; tp: number; maxBars: number; dir: "BUY" | "SELL" | "HOLD";
  pL: number; pS: number; ev: number; edge: number;
  oos: { trades: number; wr: number; meanR: number; loR: number; pf: number; maxDD: number; randomP: number; from: number; to: number } }
/** Stop / target as ATR multiples from the entry (apply to the live price). */
export interface FxLevels { slAtr: number; tpAtr: number; rr: number; maxBars: number; atr: number | null; measured: boolean }
export interface TechDecision {
  direction: "BUY" | "SELL" | "HOLD";
  source: "calibrated" | "agreement";
  /** calibrated: the model's MEASURED out-of-sample win rate %; agreement: weighted evidence agreement % (NOT a win rate) */
  value: number;
  valueLabel: string;
  /** calibrated: measured out-of-sample mean R per trade after spread (null otherwise) */
  expectancyR: number | null;
  levels: FxLevels;
  levelsLabel: string;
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
  pair: string;                       // platform code, e.g. "EURUSD" — a model is used only on pairs it was trained on
  tf: string;                         // "5m" | "15m" | "30m" | "1h" | "4h" | …
  bars: EvBar[];                      // CLOSED candles, oldest first, t = open time (ms)
  barMs: number;
  htfDir: 1 | -1 | 0;
  verdict: TechVerdict;               // unified rule-based verdict (already computed)
  hardGates: string[];                // facts that forbid any trade now (data, news, extreme volatility, cost)
  decimals?: number;
  binary?: boolean;                   // binary-options analysis: the forex models do not apply
}): TechDecision {
  const MIN_BARS = 400;               // the window the model was validated on (and complete day levels)
  const htf = new Array(inp.bars.length).fill(inp.htfDir);
  const { x, ctx } = evidenceContext(inp.bars, htf, inp.barMs);
  const families = familyReadings(ctx, inp.verdict, inp.decimals ?? 5);
  const atr = ctx && ctx.atr > 0 ? ctx.atr : null;
  const calibrated: CalibratedRead[] = [];
  // A calibrated model is used only where it was validated: forex mode, its own
  // pairs, a full window, complete prior-day levels.
  const activeHere = inp.binary ? [] : activeCalibrations(inp.tf).filter(c => c.oos.pairs.includes(inp.pair));
  const eligible = !!x && inp.bars.length >= MIN_BARS && ctx?.pdh !== null;
  if (eligible) for (const c of activeHere) {
    const s = calibratedSide(c, x!);
    calibrated.push({ profile: c.profile, sl: c.sl, tp: c.tp, maxBars: c.maxBars, dir: s.dir, pL: s.pL, pS: s.pS, ev: s.ev, edge: c.edge,
      oos: { trades: c.oos.trades, wr: c.oos.wr, meanR: c.oos.meanR, loR: c.oos.loRc, pf: c.oos.pf, maxDD: c.oos.maxDD, randomP: c.oos.randomP, from: c.oos.from, to: c.oos.to } });
  }
  const blockers = [...inp.hardGates];
  const tfTxt = (n: number) => `${n} شمعة`;
  if (calibrated.length) {
    // One deterministic profile everywhere (page, bot, auto-signals): the model
    // with the strongest out-of-sample evidence — a property of the model, not of this bar.
    const pick = calibrated.slice().sort((a, b) => b.oos.loR - a.oos.loR)[0];
    const direction = blockers.length ? "HOLD" : pick.dir;
    const value = Math.round(pick.oos.wr * 100);
    const d = (t: number) => new Date(t).toISOString().slice(0, 10);
    const levels: FxLevels = { slAtr: pick.sl, tpAtr: pick.tp, rr: pick.tp / pick.sl, maxBars: pick.maxBars, atr, measured: true };
    return {
      direction, source: "calibrated", value, expectancyR: pick.oos.meanR, levels, calibrated, families, context: ctx, blockers,
      levelsLabel: `وقف ${pick.sl} ATR / هدف ${pick.tp} ATR (عائد:مخاطرة 1:${levels.rr.toFixed(2)}) — مهلة ${tfTxt(pick.maxBars)} — من النموذج المُعايَر`,
      valueLabel: `مُقاس خارج العينة بعد السبريد: متوسط ${fmtR(pick.oos.meanR)} لكل صفقة (الحد الأدنى ${fmtR(pick.oos.loR)}) | فوز ${value}% | معامل ربح ${isFinite(pick.oos.pf) ? pick.oos.pf.toFixed(2) : "∞"} | أقصى تراجع ${pick.oos.maxDD.toFixed(1)}R | ${pick.oos.trades} صفقة ${d(pick.oos.from)}→${d(pick.oos.to)} | العائد المتوقع لهذه الشمعة ${fmtR(pick.ev)}`,
      summary: direction === "HOLD"
        ? (blockers[0] ?? `العائد المتوقع لهذه الشمعة ${fmtR(pick.ev)} أقل من عتبة الدخول ${fmtR(pick.edge)} — لا دخول`)
        : `${direction === "BUY" ? "شراء" : "بيع"} بوقف ${pick.sl} ATR وهدف ${pick.tp} ATR — نموذج مُعايَر ومُختبر على بيانات حقيقية`,
    };
  }
  const v = inp.verdict;
  const direction = blockers.length ? "HOLD" : v.direction;
  const P = DEFAULT_FX_PROFILE;
  return {
    direction, source: "agreement", value: v.agreement, expectancyR: null, calibrated, families, context: ctx,
    levels: { slAtr: P.sl, tpAtr: P.tp, rr: P.tp / P.sl, maxBars: P.maxBars, atr, measured: false },
    blockers: [...blockers, ...v.blockers],
    levelsLabel: `وقف ${P.sl} ATR / هدف ${P.tp} ATR (افتراضي، غير مُعايَر)`,
    valueLabel: `توافق الأدلة ${v.agreement}% — ليست نسبة فوز ولا نتيجة مُقاسة (${activeHere.length ? "النموذج المُعايَر مُفعَّل لكن نافذة البيانات الحالية لا تكفيه" : inp.binary ? "نماذج الفوركس المُعايَرة لا تنطبق على الخيارات الثنائية" : "النموذج لم يُعايَر بعد على بيانات حقيقية لهذا الفريم"})`,
    summary: direction === "HOLD" ? (v.blockers[0] ?? blockers[0] ?? "لا توافق كافٍ") : `${direction === "BUY" ? "شراء" : "بيع"} — قواعد فنية غير مُعايَرة`,
  };
}
