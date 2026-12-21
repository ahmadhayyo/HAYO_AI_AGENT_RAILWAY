/**
 * HAYO Trading Bot — Button-driven + Auto-Signals (owner-only)
 *
 * Manual flow:  /start → [Pair] → [Timeframe] → [Analysis type] → Results
 * Auto-signals: Periodic scan → strategies ≥ threshold → AI check → send alert
 */

import TelegramBot from "node-telegram-bot-api";
import { callProvider, callProviderVision, isProviderAvailable, PROVIDER_CONFIGS, type AIProvider } from "../hayo/providers";
import { renderChartSnapshot } from "../hayo/services/chart-snapshot";
import { getTwelveDataKey, markKeyExhausted, isRateLimitError, rotateToNextKey, checkAndMarkIfDailyExhausted, getKeyStats } from "../lib/twelvedata-keys";
import { fetchOhlcFallback, dropFormingCandle, assessData, fetchRealtimePrice } from "../hayo/market-data";
import { startLiveFeed, liveTick, liveBar, liveFeedActive, liveFeedStatus } from "../hayo/live-feed";
import { weightedVerdict, WEIGHT_MODELS, type WeightedVerdict } from "../hayo/weights-model";
import { lastBarBoxOrTrap, lastBarTrap } from "../hayo/liquidity-trap";
import { lastBarTmaSrSignal, type TmaSrBar } from "../hayo/tma-sr-strategy";
import { technicalVerdict, aiDecisionGates, DEFAULT_MIN_AGREEMENT, type TechVerdict, type VerdictInput } from "../hayo/tech-verdict";
import { aiConsensus, firstNumber, MIN_AI_ANSWERS } from "../hayo/ai-consensus";
import { lastBarFusionSignal, FUSION_HTF, fusionWarmup, normalizeFusion, DEFAULT_FUSION, FUSION_LIMITS, type FusionBar, type FusionSettings } from "../hayo/hayo-fusion";
import { decideSignal, trapAgreement, TRAP_POLICY, WEIGHTS_MIN_GRADE, minGradeFor, setFastGradeOverride, type MinGrade } from "../hayo/signal-policy";
import { runRecentBacktest, winRate, netStakes, margin95, type BacktestResult } from "../hayo/recent-backtest";
import { runTechBacktest, techBacktestReport, TECH_DEFAULT_DAYS } from "../hayo/tech-backtest";
import { decide, type TechDecision } from "../hayo/tech-decision";
import { refreshCalibrations, runCalibration, calibReport, storedCalibration, activeCalibrations, CALIB_TFS, CALIB_PROFILES } from "../hayo/tech-calib";
import { fmtR, FX_PROFILES, fxSpread } from "../hayo/fx-sim";
import { buildProReport, proReportText, ADJACENT_TF, TF_LABEL, type ProReport } from "../hayo/pro-analysis";
import { computeMarketReading, readingText, intervalSeconds, type MarketReading } from "../hayo/market-reading";
import { runClaudeEdge, edgeReport, refreshEdge, edgeRun, edgeCell, edgeLine, edgeAllows, edgeGateMode, setEdgeGateMode, EDGE_TFS } from "../hayo/claude-edge";
import { runMomentumLab, momentumReport, momentumSignal, MOMENTUM_ASSETS } from "../hayo/momentum-lab";
import { enqueueEaSignal, enqueueEaMark, getEaSettings, updateEaSettings, regenerateEaToken, setEaNotifier, TP_R } from "../hayo/ea-bridge";
import { setSuperSink, setTelegramMarket } from "../hayo/signal-bot";
import { loadBotSetting, saveBotSetting } from "../hayo/db";
import { metaFeatures, metaConfidence, META_MIN_CONF, META_ENABLED } from "../hayo/meta-model";
import { freshExtremeNoLine, trendMisaligned, type TrendGateMode } from "../hayo/extreme-filter";
import { executeDerivSignal, getDerivSettings, updateDerivSettings, setDerivToken, derivAccount, setDerivNotifier } from "../hayo/deriv-bridge";
import {
  calcRSI, calcMACD, calcBB, calcATR, calcStochastic, calcWilliamsR,
  calcPivotPoints, calcADX, calcStrategies, calcFilters, spreadCostPct, TYPICAL_SPREAD, toUtcMs, analyzeWindow,
  type StrategySignal, type FilterResult,
} from "../hayo/market-analysis";

// ─── Config ───────────────────────────────────────────────────────────
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
// Owner Telegram chat id. The env var takes precedence; the fallback is the
// platform owner's own chat id so the bot still starts and replies even when
// TELEGRAM_OWNER_CHAT_ID isn't set in the environment (a chat id is not a
// secret). startTelegramBot early-returns when this is empty, which is what
// left the bot receiving webhooks but never processing them.
const OWNER_ID  = process.env.TELEGRAM_OWNER_CHAT_ID || "34498339";

interface PairInfo { tdSymbol: string; label: string; flag: string; decimals: number }
const PAIRS: Record<string, PairInfo> = {
  EURUSD: { tdSymbol: "EUR/USD", label: "EUR/USD", flag: "🇪🇺🇺🇸", decimals: 5 },
  USDJPY: { tdSymbol: "USD/JPY", label: "USD/JPY", flag: "🇺🇸🇯🇵", decimals: 3 },
  GBPUSD: { tdSymbol: "GBP/USD", label: "GBP/USD", flag: "🇬🇧🇺🇸", decimals: 5 },
  GBPJPY: { tdSymbol: "GBP/JPY", label: "GBP/JPY", flag: "🇬🇧🇯🇵", decimals: 3 },
  USDCHF: { tdSymbol: "USD/CHF", label: "USD/CHF", flag: "🇺🇸🇨🇭", decimals: 5 },
  AUDUSD: { tdSymbol: "AUD/USD", label: "AUD/USD", flag: "🇦🇺🇺🇸", decimals: 5 },
  NZDUSD: { tdSymbol: "NZD/USD", label: "NZD/USD", flag: "🇳🇿🇺🇸", decimals: 5 },
  USDCAD: { tdSymbol: "USD/CAD", label: "USD/CAD", flag: "🇺🇸🇨🇦", decimals: 5 },
  EURGBP: { tdSymbol: "EUR/GBP", label: "EUR/GBP", flag: "🇪🇺🇬🇧", decimals: 5 },
  EURJPY: { tdSymbol: "EUR/JPY", label: "EUR/JPY", flag: "🇪🇺🇯🇵", decimals: 3 },
  EURCHF: { tdSymbol: "EUR/CHF", label: "EUR/CHF", flag: "🇪🇺🇨🇭", decimals: 5 },
  AUDCAD: { tdSymbol: "AUD/CAD", label: "AUD/CAD", flag: "🇦🇺🇨🇦", decimals: 5 },
  XAUUSD: { tdSymbol: "XAU/USD", label: "XAU/USD", flag: "🥇",     decimals: 2 },
  XAGUSD: { tdSymbol: "XAG/USD", label: "XAG/USD", flag: "🥈",     decimals: 4 },
  BTCUSD: { tdSymbol: "BTC/USD", label: "BTC/USD", flag: "₿",      decimals: 2 },
  ETHUSD: { tdSymbol: "ETH/USD", label: "ETH/USD", flag: "⟠",      decimals: 2 },
  USOIL:  { tdSymbol: "CL",     label: "US Oil",   flag: "🛢️",     decimals: 2 },
  US30:   { tdSymbol: "DJIA",   label: "US30/DJI", flag: "🏛️",     decimals: 0 },
};

// TwelveData interval config per bot timeframe key
interface TfConfig { interval: string; outputsize: number; label: string }
const TIMEFRAMES: Record<string, TfConfig> = {
  "1m":  { interval: "1min",  outputsize: 900, label: "1 دقيقة"  }, // MTF TMA/SR history + liquidity-trap warm-up
  "5m":  { interval: "5min",  outputsize: 900, label: "5 دقائق"  }, // ≥ 2 full FX days for the calibrated evidence model
  "15m": { interval: "15min", outputsize: 450, label: "15 دقيقة" },
  "30m": { interval: "30min", outputsize: 450, label: "30 دقيقة" }, // HAYO FUSION: RSI band + warm-up
  "1h":  { interval: "1h",    outputsize: 450, label: "ساعة"     },
  "4h":  { interval: "4h",    outputsize: 450, label: "4 ساعات"  },
  "1d":  { interval: "1day",  outputsize: 450, label: "يومي"     },
};

// ─── Auto-Signal Config ───────────────────────────────────────────────
interface AutoConfig {
  enabled: boolean;
  minConsensus: number;       // minimum % strategies agreement (e.g. 75)
  minAIConfidence: number;    // minimum avg AI confidence (e.g. 70)
  pairs: string[];            // pairs to scan
  timeframes: string[];       // timeframes to scan
  intervalMinutes: number;    // scan every X minutes
  useAI: boolean;             // true: AI plurality decides; false: technical-only signals
  binary: boolean;            // binary-options mode: CALL/PUT + expiry, no SL/TP, no spread gate
  binaryExpiry: number;       // expiry in candles (3/5/7/10); 0 = auto (decided by the analysis)
  binaryUseWeights: boolean;   // optionally add the legacy weighting strategy to the two indicator engines
  binaryUseTmaSr: boolean;     // Engine 1 (TMA + S/R). Off: 50.5% on 1,706 live signals regraded at expiry
  binaryUseBox: boolean;       // breaker-box entries. Off: 39–50%; only its liquidity-trap reversal has an edge
  binaryUseFusion: boolean;    // main engine: the owner's HAYO ULTIMATE FUSION indicator (1 candle + G1/G2)
  binaryUseTrap: boolean;      // liquidity-trap reversal (optional since HAYO FUSION became the main engine)
  binaryUseTech: boolean;      // technical analysis (unified verdict) when its agreement ≥ minConsensus
  fusion: FusionSettings;      // HAYO ULTIMATE FUSION inputs (same as the indicator's control panel)
  fusionAlertDot: boolean;     // true: alert the moment the signal appears (like the indicator's dot); false: 8 s before the close
}

const defaultAutoConfig: AutoConfig = {
  enabled: false,
  minConsensus: 70,
  minAIConfidence: 70,
  pairs: Object.keys(PAIRS),
  timeframes: ["15m", "1h"],
  intervalMinutes: 1,
  useAI: true,
  binary: false,
  binaryExpiry: 0,
  binaryUseWeights: false,
  binaryUseTmaSr: false,
  binaryUseBox: false,
  binaryUseFusion: true,
  binaryUseTrap: false,
  binaryUseTech: false,
  fusion: normalizeFusion(DEFAULT_FUSION),
  fusionAlertDot: true,
};
/**
 * Liquidity-trap session gate (UTC hours), 1m/5m only. Replay of 14 FX/metal
 * pairs, 5m, Feb–Nov 2026: trap 58.6% (n=454) inside 03–19 UTC vs 50.9%
 * (n=373) in 20–02 UTC (rollover + thin late-US/early-Asia liquidity). Chosen
 * on Feb–Jul, held on Aug–Nov (56–57%). 23:00–05:59 Syria time is skipped.
 * 15m showed no such hour effect, so it is not gated.
 */
const TRAP_SKIP_UTC_HOURS = new Set([20, 21, 22, 23, 0, 1, 2]);
const TRAP_SESSION_TFS = new Set(["1m", "5m"]);
/**
 * Default trap expiry (candles) when the expiry setting is "auto". Same replay:
 * 15m → 3 candles 62–65% (Feb–Jul 65%, Aug–Nov 62–65%); 5m → 1 candle 58.6%
 * in session; longer expiries fade (15m × 5 candles: 52–54%).
 */
const TRAP_EXPIRY_BY_TF: Record<string, number> = { "1m": 1, "5m": 1, "15m": 3 };
/** Binary trade still running per pair:tf (a new one opens only after it expires). */
const binaryBusyUntil = new Map<string, number>();
// Fusion breaker-box/trap signals are deduplicated per strategy and closed bar;
// each strategy has its own expiry lock so one engine never masks another.
const fusionSignalSeenAt = new Map<string, number>();
// Dots the indicator latched while their candle was forming (pair:tf → bar time → dir).
// Like its StoreSignal: once shown a dot never disappears and it keeps counting
// for the sequence/cooldown even if the closed candle no longer meets the rule.
const fusionLatched = new Map<string, Map<number, 1 | -1>>();
// A weights signal claims its pair+model until the trade expires, so two scans
// running at once (manual + automatic, or convergence + auto) never send it twice.
const weightedClaims = new Map<string, number>();

/** Binary payout assumed for the journal's R and break-even (override: HAYO_BINARY_PAYOUT=0.8). */
const BINARY_PAYOUT = Number(process.env.HAYO_BINARY_PAYOUT ?? 0.83);
const TF_MINUTES: Record<string, number> = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "1d": 1440 };

let autoConfig: AutoConfig = { ...defaultAutoConfig };
let autoScanTimers: NodeJS.Timeout[] = [];   // intervals + pending minute-align timeouts

const SIGNAL_COOLDOWN_MS = 4 * 60 * 60 * 1000;

// ─── Session State ────────────────────────────────────────────────────
// Declared inside startTelegramBot so each bot instance has independent state
interface Session { pair?: string; tf?: string; settingsContext?: string }

// ─── Keyboards ────────────────────────────────────────────────────────
function pairsKeyboard(): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: "━━ 💱 العملات الرئيسية ━━", callback_data: "noop" }],
      [
        { text: "🇪🇺🇺🇸 EUR/USD", callback_data: "pair:EURUSD" },
        { text: "🇺🇸🇯🇵 USD/JPY", callback_data: "pair:USDJPY" },
        { text: "🇬🇧🇺🇸 GBP/USD", callback_data: "pair:GBPUSD" },
      ],
      [
        { text: "🇬🇧🇯🇵 GBP/JPY", callback_data: "pair:GBPJPY" },
        { text: "🇺🇸🇨🇭 USD/CHF", callback_data: "pair:USDCHF" },
        { text: "🇦🇺🇺🇸 AUD/USD", callback_data: "pair:AUDUSD" },
      ],
      [
        { text: "🇳🇿🇺🇸 NZD/USD", callback_data: "pair:NZDUSD" },
        { text: "🇺🇸🇨🇦 USD/CAD", callback_data: "pair:USDCAD" },
      ],
      [{ text: "━━ 🔀 الأزواج المتقاطعة ━━", callback_data: "noop" }],
      [
        { text: "🇪🇺🇬🇧 EUR/GBP", callback_data: "pair:EURGBP" },
        { text: "🇪🇺🇯🇵 EUR/JPY", callback_data: "pair:EURJPY" },
        { text: "🇪🇺🇨🇭 EUR/CHF", callback_data: "pair:EURCHF" },
      ],
      [
        { text: "🇦🇺🇨🇦 AUD/CAD", callback_data: "pair:AUDCAD" },
      ],
      [{ text: "━━ 🥇 المعادن والسلع ━━", callback_data: "noop" }],
      [
        { text: "🥇 ذهب XAU", callback_data: "pair:XAUUSD" },
        { text: "🥈 فضة XAG", callback_data: "pair:XAGUSD" },
        { text: "🛢️ نفط Oil", callback_data: "pair:USOIL" },
      ],
      [{ text: "━━ 📊 كريبتو ومؤشرات ━━", callback_data: "noop" }],
      [
        { text: "₿ BTC/USD", callback_data: "pair:BTCUSD" },
        { text: "⟠ ETH/USD", callback_data: "pair:ETHUSD" },
        { text: "🏛️ US30/DJI", callback_data: "pair:US30" },
      ],
      [
        { text: `📡 إشارات تلقائية ${autoConfig.enabled ? "✅" : "❌"}`, callback_data: "auto:menu" },
        { text: `🎯 التطابق ${convergenceConfig.enabled ? "✅" : "❌"}`, callback_data: "conv:menu" },
      ],
    ],
  };
}

function timeframesKeyboard(): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "1 دقيقة",  callback_data: "tf:1m" },
        { text: "5 دقائق",  callback_data: "tf:5m" },
        { text: "15 دقيقة", callback_data: "tf:15m" },
      ],
      [
        { text: "30 دقيقة", callback_data: "tf:30m" },
        { text: "ساعة كاملة", callback_data: "tf:1h" },
      ],
      [
        { text: "4 ساعات", callback_data: "tf:4h" },
        { text: "يومي", callback_data: "tf:1d" },
      ],
      [{ text: "◀️ تغيير الزوج", callback_data: "back:pairs" }],
    ],
  };
}

function analysisTypeKeyboard(): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: "⚡ تقني فوري (بدون AI)", callback_data: "analyze:quick" }],
      [{ text: "🤖 تحليل كامل بالذكاء الاصطناعي", callback_data: "analyze:full" }],
      [
        { text: "◀️ تغيير الإطار", callback_data: "back:timeframes" },
        { text: "🔄 تغيير الزوج",  callback_data: "back:pairs" },
      ],
    ],
  };
}

function afterResultKeyboard(): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "⚡ تقني مجدداً",  callback_data: "analyze:quick" },
        { text: "🤖 AI مجدداً",    callback_data: "analyze:full" },
      ],
      [
        { text: "🔄 تغيير الإطار", callback_data: "back:timeframes" },
        { text: "🏠 زوج جديد",    callback_data: "back:pairs" },
      ],
    ],
  };
}

// ─── Auto-Signal Settings Keyboards ──────────────────────────────────
function autoMenuKeyboard(): TelegramBot.InlineKeyboardMarkup {
  const c = autoConfig;
  const pf: Record<string, string> = {
    EURUSD:"🇪🇺🇺🇸", USDJPY:"🇺🇸🇯🇵", GBPUSD:"🇬🇧🇺🇸", GBPJPY:"🇬🇧🇯🇵",
    USDCHF:"🇺🇸🇨🇭", AUDUSD:"🇦🇺🇺🇸", NZDUSD:"🇳🇿🇺🇸", USDCAD:"🇺🇸🇨🇦",
    EURGBP:"🇪🇺🇬🇧", EURJPY:"🇪🇺🇯🇵", EURCHF:"🇪🇺🇨🇭", AUDCAD:"🇦🇺🇨🇦",
    XAUUSD:"🥇", XAGUSD:"🥈", BTCUSD:"₿", ETHUSD:"⟠", USOIL:"🛢️", US30:"🏛️",
  };
  const pairLabel: Record<string, string> = {
    EURUSD:"EUR/USD", USDJPY:"USD/JPY", GBPUSD:"GBP/USD", GBPJPY:"GBP/JPY",
    USDCHF:"USD/CHF", AUDUSD:"AUD/USD", NZDUSD:"NZD/USD", USDCAD:"USD/CAD",
    EURGBP:"EUR/GBP", EURJPY:"EUR/JPY", EURCHF:"EUR/CHF", AUDCAD:"AUD/CAD",
    XAUUSD:"XAU/USD", XAGUSD:"XAG/USD", BTCUSD:"BTC/USD", ETHUSD:"ETH/USD",
    USOIL:"Oil", US30:"US30",
  };
  const pb = (p: string) => ({ text: `${c.pairs.includes(p)?"✅ ":""}${pf[p]||""}${pairLabel[p]||p}`, callback_data: `auto:pair:${p}` });
  const allPairsCount = c.pairs.length;
  const totalPairs = Object.keys(PAIRS).length;

  return {
    inline_keyboard: [
      [{ text: `${c.enabled ? "🔴 إيقاف الإشارات التلقائية" : "🟢 تفعيل الإشارات التلقائية"}`, callback_data: "auto:toggle" }],
      [{ text: "▶️ فحص فوري الآن (SCAN)", callback_data: "auto:now" }],
      [{ text: "━━ نوع التداول ━━", callback_data: "auto:noop" }],
      [
        { text: `${!c.binary ? "✅ " : ""}📈 فوركس (وقف/هدف)`, callback_data: "auto:mode:forex" },
        { text: `${c.binary ? "✅ " : ""}🎰 خيارات ثنائية`, callback_data: "auto:mode:binary" },
      ],
      ...(c.binary ? [
        [{ text: `${c.binaryExpiry===0?"✅ ":""}⌛ مدة تلقائية (يحددها التحليل)`, callback_data: "auto:exp:0" }],
        [
          { text: `${c.binaryExpiry===3?"✅ ":""}3`, callback_data: "auto:exp:3" },
          { text: `${c.binaryExpiry===5?"✅ ":""}5`, callback_data: "auto:exp:5" },
          { text: `${c.binaryExpiry===7?"✅ ":""}7`, callback_data: "auto:exp:7" },
          { text: `${c.binaryExpiry===10?"✅ ":""}10 شموع`, callback_data: "auto:exp:10" },
        ],
        [{ text: `${c.binaryUseFusion ? "✅" : "⬜"} 🎯 المحرك الأساسي: HAYO ULTIMATE FUSION`, callback_data: "auto:binfusion:toggle" }],
        [{ text: "⚙️ إعدادات HAYO ULTIMATE FUSION", callback_data: "fus:menu" }],
        [{ text: `${c.binaryUseTech ? "✅" : "⬜"} 📊 التحليل الفني (تطابق ≥ ${c.minConsensus}%)`, callback_data: "auto:bintech:toggle" }],
        ...(c.binaryUseTech ? [[
          { text: `${c.minConsensus===65?"✅ ":""}65%`, callback_data: "auto:cons:65" },
          { text: `${c.minConsensus===70?"✅ ":""}70%`, callback_data: "auto:cons:70" },
          { text: `${c.minConsensus===75?"✅ ":""}75%`, callback_data: "auto:cons:75" },
          { text: `${c.minConsensus===85?"✅ ":""}85%`, callback_data: "auto:cons:85" },
        ]] : []),
        [{ text: `${c.binaryUseTrap ? "✅ فخ السيولة مفعّل" : "➕ تفعيل فخ السيولة"}`, callback_data: "auto:bintrap:toggle" }],
        [{ text: `${c.binaryUseTmaSr ? "✅ TMA/SR مفعّل" : "➕ تفعيل TMA/SR (50% — غير مُوصى)"}`, callback_data: "auto:bintmasr:toggle" }],
        [{ text: `${c.binaryUseBox ? "✅ الصناديق مفعّلة" : "➕ تفعيل الصناديق (≤50% — غير مُوصى)"}`, callback_data: "auto:binbox:toggle" }],
        [{ text: `${c.binaryUseWeights ? "✅ الأوزان مضافة" : "➕ إضافة نظام الأوزان"}`, callback_data: "auto:binweights:toggle" }],
      ] : []),
      ...(c.binary ? [] : [
        [{ text: "━━ نوع التحليل ━━", callback_data: "auto:noop" }],
        [
          { text: `${c.useAI ? "✅ " : ""}🤖 مع AI`, callback_data: "auto:ai:on" },
          { text: `${!c.useAI ? "✅ " : ""}⚡ بدون AI (فني)`, callback_data: "auto:ai:off" },
        ],
        [{ text: `━━ الحد الأدنى للتطابق الفني: ${c.minConsensus}% ━━`, callback_data: "auto:noop" }],
        [
          { text: `${c.minConsensus===65?"✅ ":""}65%`, callback_data: "auto:cons:65" },
          { text: `${c.minConsensus===70?"✅ ":""}70%`, callback_data: "auto:cons:70" },
          { text: `${c.minConsensus===75?"✅ ":""}75%`, callback_data: "auto:cons:75" },
          { text: `${c.minConsensus===85?"✅ ":""}85%`, callback_data: "auto:cons:85" },
        ],
        [{ text: `━━ ثقة AI الأدنى: ${c.minAIConfidence}% ━━`, callback_data: "auto:noop" }],
        [
          { text: `${c.minAIConfidence===60?"✅ ":""}60%`, callback_data: "auto:aiconf:60" },
          { text: `${c.minAIConfidence===70?"✅ ":""}70%`, callback_data: "auto:aiconf:70" },
          { text: `${c.minAIConfidence===80?"✅ ":""}80%`, callback_data: "auto:aiconf:80" },
        ],
      ]),
      [{ text: `━━ الأزواج المراقَبة (${allPairsCount}/${totalPairs}) ━━`, callback_data: "auto:noop" }],
      [{ text: `${allPairsCount===totalPairs?"✅ ":""}تحديد/إلغاء الكل`, callback_data: "auto:pair:ALL" }],
      [pb("EURUSD"), pb("USDJPY"), pb("GBPUSD")],
      [pb("GBPJPY"), pb("USDCHF"), pb("AUDUSD")],
      [pb("NZDUSD"), pb("USDCAD"), pb("EURGBP")],
      [pb("EURJPY"), pb("EURCHF"), pb("AUDCAD")],
      [pb("XAUUSD"), pb("XAGUSD"), pb("BTCUSD")],
      [pb("ETHUSD"), pb("USOIL"), pb("US30")],
      [{ text: `━━ الإطارات الزمنية (${c.timeframes.length}/${Object.keys(TIMEFRAMES).length}) ━━`, callback_data: "auto:noop" }],
      [{ text: `${c.timeframes.length === Object.keys(TIMEFRAMES).length ? "✅ " : ""}تحديد/إلغاء كل الفريمات`, callback_data: "auto:tf:ALL" }],
      [
        { text: `${c.timeframes.includes("1m") ?"✅ ":""}1م`,   callback_data: "auto:tf:1m" },
        { text: `${c.timeframes.includes("5m") ?"✅ ":""}5م`,   callback_data: "auto:tf:5m" },
        { text: `${c.timeframes.includes("15m")?"✅ ":""}15م`,  callback_data: "auto:tf:15m" },
      ],
      [
        { text: `${c.timeframes.includes("30m")?"✅ ":""}30م`,  callback_data: "auto:tf:30m" },
        { text: `${c.timeframes.includes("1h") ?"✅ ":""}1س`,   callback_data: "auto:tf:1h" },
        { text: `${c.timeframes.includes("4h") ?"✅ ":""}4س`,   callback_data: "auto:tf:4h" },
        { text: `${c.timeframes.includes("1d") ?"✅ ":""}يومي`, callback_data: "auto:tf:1d" },
      ],
      [{ text: "━━ فترة الفحص التلقائي ━━", callback_data: "auto:noop" }],
      [
        { text: `${c.intervalMinutes===1 ?"✅ ":""}1د`,   callback_data: "auto:interval:1" },
        { text: `${c.intervalMinutes===5 ?"✅ ":""}5د`,   callback_data: "auto:interval:5" },
        { text: `${c.intervalMinutes===15?"✅ ":""}15د`,  callback_data: "auto:interval:15" },
        { text: `${c.intervalMinutes===30?"✅ ":""}30د`,  callback_data: "auto:interval:30" },
      ],
      [{ text: "◀️ رجوع للقائمة الرئيسية", callback_data: "back:pairs" }],
    ],
  };
}

// ─── Indicator Helpers ────────────────────────────────────────────────
function smaN(arr: number[], n: number) {
  if (arr.length < n) return arr[arr.length - 1] ?? 0;
  return arr.slice(-n).reduce((a, b) => a + b, 0) / n;
}
function emaN(arr: number[], n: number) {
  if (!arr.length) return 0;
  const k = 2 / (n + 1);
  let e = arr[0];
  for (let i = 1; i < arr.length; i++) e = arr[i] * k + e * (1 - k);
  return e;
}

// Strategy/filter shapes now come from the shared market-analysis module (15
// strategies). Sig/Flt kept as aliases so the message builders below are unchanged.
type Sig = StrategySignal;
type Flt = FilterResult;

// ─── Market Data — TwelveData API ─────────────────────────────────────
interface CacheEntry { data: any; ts: number }
const marketCache = new Map<string, CacheEntry>();
/** last closed bar the professional auto-scan judged, per pair/TF (one report per bar) */
const proSeenBar = new Map<string, string>();
// A failed fetch is not retried for a short while: the dot scan runs every few
// seconds, and re-asking a feed that just refused only makes it throttle harder.
const marketFailUntil = new Map<string, { until: number; msg: string }>();
const MARKET_FAIL_BACKOFF_MS = 15_000;
const CACHE_TTL_MS = 3 * 60 * 1000; // 3-minute cache (capped at half a bar, see fetchMarketCandles)
const INTERVAL_MIN: Record<string, number> = { "1min": 1, "5min": 5, "15min": 15, "30min": 30, "1h": 60, "4h": 240, "1day": 1440, "1week": 10080 };

/**
 * useTwelveData: manual analyses (a person is waiting) try TwelveData first —
 * a fast single attempt per key. Background scans never touch it: scanning 18
 * pairs × 3 TFs every few minutes used up the daily TwelveData credits within
 * minutes, which is why every request had been falling back to Yahoo.
 */
/**
 * Live quote AT THE MOMENT of analysis (5 s cache per symbol), attached to every
 * fetchMarket result — the indicators stay on closed candles, but the price
 * shown, the entry and the ATR levels are anchored to the live market, so the
 * message matches the chart at the second it was produced. A quote that
 * disagrees with the candles by > 3 ATR (feeds out of sync) is ignored.
 */
const liveCache = new Map<string, { price: number; source: string; at: number }>();
// Polling fallback (no stream): the polled "live" price is only the close of the
// newest 1-minute candle, so asking more often adds load, not accuracy — the
// free feed starts refusing requests at ~1 quote/pair/10 s.
const LIVE_TTL_MS = 30_000;
async function withLivePrice<T extends { price: number; ATR: number }>(symbol: string, d: T): Promise<T & { livePrice: number | null; liveSource: string | null; liveAt: number }> {
  let q = liveCache.get(symbol);
  const streamed = liveTick(symbol);                 // live stream tick — always the freshest
  if (streamed) q = { price: streamed.price, source: streamed.source, at: streamed.at };
  else if (!q || Date.now() - q.at > LIVE_TTL_MS) {
    try {
      const rt = await fetchRealtimePrice(symbol, { skipTwelveData: true });
      if (rt) { q = { price: rt.price, source: rt.source, at: Date.now() }; liveCache.set(symbol, q); }
    } catch { /* no live quote */ }
  }
  const ok = !!q && Date.now() - q.at < 60_000 && isFinite(q.price) && (!(d.ATR > 0) || Math.abs(q.price - d.price) <= 3 * d.ATR);
  return { ...d, livePrice: ok ? q!.price : null, liveSource: ok ? q!.source : null, liveAt: ok ? q!.at : Date.now() };
}

/** Price to trade from: the live quote when available, else the last closed candle. */
function tradePrice(d: any): number { return typeof d.livePrice === "number" && isFinite(d.livePrice) ? d.livePrice : d.price; }

/**
 * Professional top-down report for a MANUAL forex analysis (pro-analysis.ts):
 * the adjacent higher frame (direction), the selected frame, the adjacent lower
 * frame (entry timing) and daily bars for prior day / week levels — e.g. a 5m
 * analysis reads 15m + 5m + 1m. Stored on `d.proReport`; binary mode is skipped.
 */
async function attachProReport(pair: string, tf: string, d: any, news: { impact: string; minutesUntil: number | null; currency: string; title: string }[] = [], opts: { binary?: boolean } = {}): Promise<void> {
  if (d?.binary && !opts.binary) return;
  void refreshEdge();                                   // Claude Edge cell records (cached, re-read every 10 min)
  try {
    const iv = TIMEFRAMES[tf]?.interval;
    const adj = (iv && ADJACENT_TF[iv]) || { higher: null, lower: null };
    const get = (interval: string | null, outputsize: number) => interval
      ? fetchMarket(pair, { interval, outputsize, label: TF_LABEL[interval] ?? interval }).catch(() => null)
      : Promise.resolve(null);
    const [hi, lo, daily] = await Promise.all([get(adj.higher, 300), get(adj.lower, 300), iv === "1day" ? Promise.resolve(null) : get("1day", 30)]);
    const bars = (x: any) => (Array.isArray(x?.candlesLong) ? x.candlesLong : Array.isArray(x?.candles) ? x.candles : [])
      .map((c: any) => ({ t: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close }))
      .filter((b: any) => isFinite(b.t) && isFinite(b.close));
    const hiB = bars(hi), loB = bars(lo), dB = bars(daily);
    const high = news.filter(e => e.impact === "High" && e.minutesUntil !== null).sort((a, b) => Math.abs(a.minutesUntil!) - Math.abs(b.minutesUntil!))[0];
    const m = high ? Math.abs(high.minutesUntil!) : Infinity;
    d.proReport = buildProReport({
      pair, tf: TF_LABEL[iv] ?? tf, decimals: PAIRS[pair]?.decimals ?? 5,
      bars: (Array.isArray(d.candles) ? d.candles : []).map((c: any) => ({ t: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close })),
      higher: adj.higher && hiB.length >= 60 ? { tf: TF_LABEL[adj.higher] ?? adj.higher, bars: hiB } : null,
      lower: adj.lower && loB.length >= 60 ? { tf: TF_LABEL[adj.lower] ?? adj.lower, bars: loB } : null,
      daily: dB.length ? dB : null,
      price: tradePrice(d),
      news: high ? { danger: m <= 15, caution: m <= 60, label: `${high.currency} ${high.title} ${high.minutesUntil! >= 0 ? `بعد ${high.minutesUntil} د` : `منذ ${-high.minutesUntil!} د`}` } : undefined,
      poorData: d.poorData ? `${d.qualityNote} — ${d.dataSource}` : null,
      market24x7: pair === "BTCUSD" || pair === "ETHUSD",
      spread: opts.binary ? null : fxSpread(pair),             // a binary option pays no spread
    }) as ProReport;
  } catch (e: any) { console.warn("[proReport] bot:", e?.message); }
}

/** "💰 price" line: live quote with its exact time, plus the last closed candle. */
function priceLine(d: any): string {
  const t = (ms: number) => localAndUtc(ms);
  const closeAt = d.datetime ? localAndUtc(toUtcMs(String(d.datetime))).slice(0, 5) : "";
  return typeof d.livePrice === "number"
    ? `💰 <b>${d.fmt(d.livePrice)}</b> حي (${escHtml(d.liveSource || "")}) ⏱ <i>${t(d.liveAt)}</i>\n🕯 إغلاق آخر شمعة مكتملة <code>${d.fmt(d.price)}</code> <i>(شمعة ${closeAt})</i>`
    : `💰 <b>${d.fmt(d.price)}</b> <i>إغلاق شمعة ${closeAt} UTC — لا سعر حي متاح</i>`;
}

async function fetchMarket(pair: string, tfCfg: TfConfig, opts: { useTwelveData?: boolean } = {}) {
  const p = PAIRS[pair];
  return withLivePrice(p.tdSymbol, await fetchMarketCandles(pair, tfCfg, opts));
}

// Scanners running side by side (auto + convergence) ask for the same candles
// at the same moment: share one in-flight request instead of hitting the feed
// twice (Dukascopy then throttles and requests stall).
const marketInflight = new Map<string, Promise<any>>();
function fetchMarketCandles(pair: string, tfCfg: TfConfig, opts: { useTwelveData?: boolean } = {}): Promise<any> {
  const key = `${pair}:${tfCfg.interval}:${tfCfg.outputsize}:${opts.useTwelveData ? "td" : "fb"}`;
  const running = marketInflight.get(key);
  if (running) return running;
  const pr = fetchMarketCandlesOnce(pair, tfCfg, opts).finally(() => marketInflight.delete(key));
  marketInflight.set(key, pr);
  return pr;
}

async function fetchMarketCandlesOnce(pair: string, tfCfg: TfConfig, opts: { useTwelveData?: boolean } = {}) {
  const p = PAIRS[pair];
  const cacheKey = `${pair}:${tfCfg.interval}:${tfCfg.outputsize}:${opts.useTwelveData ? "td" : "fb"}`;

  const cached = marketCache.get(cacheKey);
  // Never serve candles older than half a bar: a 3-minute cache made the
  // 1-minute models decide on bars up to 3 closes old.
  const ttl = Math.min(CACHE_TTL_MS, (INTERVAL_MIN[tfCfg.interval] ?? 3) * 30_000);
  // ...and never across a candle close: data fetched before the current candle
  // opened lacks the candle that just closed (the post-close scan needs it).
  const barMs = (INTERVAL_MIN[tfCfg.interval] ?? 3) * 60_000;
  const sameBar = cached && Math.floor(cached.ts / barMs) === Math.floor(Date.now() / barMs);
  // Candles are closed-only: once the cache holds the candle that closed right
  // before the current one, nothing in it can change until the next close.
  const lastClosed = cached ? Number(cached.data?.candles?.[cached.data.candles.length - 1]?.time) * 1000 : NaN;
  const complete = cached && !cached.data?.poorData && lastClosed + barMs === Math.floor(Date.now() / barMs) * barMs;
  if (cached && sameBar && (complete || Date.now() - cached.ts < ttl)) return cached.data;
  const failed = marketFailUntil.get(cacheKey);
  if (failed && Date.now() < failed.until) throw new Error(failed.msg);

  let json: any = null;
  let source = "";
  const tryTwelveData = async () => {
    let apiKey = getTwelveDataKey();
    for (let attempt = 0; apiKey && attempt < 2; attempt++) {
      const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(p.tdSymbol)}&interval=${tfCfg.interval}&outputsize=${tfCfg.outputsize}&timezone=UTC&apikey=${apiKey}`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (res.status === 429) { rotateToNextKey(); apiKey = getTwelveDataKey(); continue; }
        if (!res.ok) return;
        const j = await res.json() as any;
        if (j.status === "error" && isRateLimitError(j)) {
          const isDailyDone = await checkAndMarkIfDailyExhausted(apiKey);
          if (!isDailyDone) rotateToNextKey();
          apiKey = getTwelveDataKey();
          continue;
        }
        if (j.status !== "error" && Array.isArray(j.values) && j.values.length) { json = j; source = "twelvedata"; }
        return;
      } catch { return; }
    }
  };

  // Provider order: [TwelveData — manual only] → OANDA → Binance (crypto) → Yahoo.
  // A frozen/flat TwelveData series is replaced by a fresh fallback when one exists.
  if (opts.useTwelveData) await tryTwelveData();
  if (!json || !assessData(p.tdSymbol, json.values, tfCfg.interval).usable) {
    try {
      const fb = await fetchOhlcFallback(p.tdSymbol, tfCfg.interval, tfCfg.outputsize);
      if (fb && (!json || fb.quality.usable)) { json = fb; source = fb.meta.source; }
    } catch { /* none */ }
  }

  if (!json || json.status === "error" || !json.values || !Array.isArray(json.values)) {
    const msg = (json && json.message) || "لا توجد بيانات سوق (TwelveData/OANDA/Yahoo)";
    marketFailUntil.set(cacheKey, { until: Date.now() + MARKET_FAIL_BACKOFF_MS, msg });
    throw new Error(msg);
  }
  marketFailUntil.delete(cacheKey);

  // Closed candles only — same rule as the web engine, so both agree.
  const closedValues = dropFormingCandle(json.values, tfCfg.interval);
  const quality = assessData(p.tdSymbol, closedValues, tfCfg.interval);
  const flatShare = quality.flatShare;
  const allCandles = [...closedValues].reverse();
  // 5m fetches 900 bars only so the calibrated evidence model sees two full FX
  // days; every rule-based engine keeps its 450-bar window (S/R levels, touch
  // counts and the replay /backtest_tech depend on the window length).
  const rawCandles = tfCfg.interval === "5min" ? allCandles.slice(-450) : allCandles;
  if (rawCandles.length < 20) throw new Error("بيانات غير كافية من مزود البيانات");

  const closes = rawCandles.map((c: any) => parseFloat(c.close));
  const highs  = rawCandles.map((c: any) => parseFloat(c.high));
  const lows   = rawCandles.map((c: any) => parseFloat(c.low));
  const opens  = rawCandles.map((c: any) => parseFloat(c.open));
  const volumes = rawCandles.map((c: any) => parseFloat(c.volume ?? "0") || 0);

  const price  = closes[closes.length - 1];
  const dec    = p.decimals;
  const fmt    = (n: number) => n.toFixed(dec);

  // One shared computation (hayo/market-analysis analyzeWindow) — the replay
  // backtest (/backtest_tech) runs the very same code on historical windows.
  const W = analyzeWindow(
    rawCandles.map((c: any, i: number) => ({ open: opens[i], high: highs[i], low: lows[i], close: closes[i], volume: volumes[i], time: c.datetime })),
    { market24x7: pair === "BTCUSD" || pair === "ETHUSD" },
  );
  const { RSI, SMA20, SMA50, SMA200, MACD, BB, ATR, STOCH, WILLR, PIVOTS, ADX, strategies, filters } = W;

  const marketResult = {
    price, fmt, RSI, SMA20, SMA50, SMA200, MACD, BB, ATR,
    STOCH, WILLR, PIVOTS, ADX,
    strategies, filters,
    datetime: rawCandles[rawCandles.length - 1].datetime,
    // Where the candles came from and whether they are usable (see flatCandleShare).
    dataSource: source || "?",
    flatShare,
    poorData: !quality.usable,
    qualityNote: quality.note,
    // Raw closed candles (epoch seconds) — used to draw the chart snapshot the
    // vision models read, so image and indicators come from identical data.
    candles: rawCandles.map((c: any, i: number) => ({
      time: Math.floor(toUtcMs(String(c.datetime)) / 1000),
      open: opens[i], high: highs[i], low: lows[i], close: closes[i], volume: volumes[i],
    })),
    // The full fetched window — for the evidence model (decide()) only.
    candlesLong: allCandles.map((c: any) => ({
      time: Math.floor(toUtcMs(String(c.datetime)) / 1000),
      open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close),
    })),
  };

  // Descriptive market reading (statistical MTF S/R + extremes) — never a signal.
  try {
    (marketResult as any).reading = computeMarketReading(marketResult.candlesLong, intervalSeconds(tfCfg.interval), dec);
  } catch (e: any) { console.warn("[Bot] marketReading:", e?.message); }

  marketCache.set(cacheKey, { data: marketResult, ts: Date.now() });
  console.log(`[Bot] ✅ ${pair} ${tfCfg.interval} via ${source || "?"} — ${closes.length} candles, price: ${fmt(price)}`);
  return marketResult;
}

// ─── Higher-timeframe (MTF) bias — top-down context ───────────────────
const HTF_MAP: Record<string, { interval: string; label: string }> = {
  "1m": { interval: "15min", label: "15د" }, "5m": { interval: "1h", label: "1س" },
  "15m": { interval: "4h", label: "4س" }, "30m": { interval: "4h", label: "4س" }, "1h": { interval: "1day", label: "يومي" },
  "4h": { interval: "1day", label: "يومي" }, "1d": { interval: "1week", label: "أسبوعي" },
};
async function computeHtfBias(pair: string, tf: string): Promise<string> {
  const h = HTF_MAP[tf];
  if (!h) return "";
  try {
    const d = await fetchMarket(pair, { interval: h.interval, outputsize: 60, label: h.label });
    const bull = d.price > d.SMA20 && d.SMA20 >= d.SMA50;
    const bear = d.price < d.SMA20 && d.SMA20 <= d.SMA50;
    const trend = bull ? "📈 صاعد" : bear ? "📉 هابط" : "↔️ عرضي";
    return `الإطار الأعلى (${h.label}): <b>${trend}</b>${bull ? " — يفضّل الشراء/المسايرة" : bear ? " — يفضّل البيع/المسايرة" : " — حذر أكبر"}`;
  } catch { return ""; }
}

// ─── Consensus Calculator ─────────────────────────────────────────────
// Technical agreement: share of the strategies that TOOK a side (BUY or SELL)
// that agree, and at least MIN_AGREEING of them. Previously the share was over
// all 15 strategies, neutral ones included — "75%" needed 12/15 on one side,
// which almost never happens, so auto-signals and convergence never fired.
const MIN_AGREEING = 4;
function calcConsensus(strategies: Sig[]): { direction: "BUY"|"SELL"|"NEUTRAL"; pct: number; buys: number; sells: number } {
  const buys  = strategies.filter(s=>s.signal==="BUY").length;
  const sells = strategies.filter(s=>s.signal==="SELL").length;
  const dom = Math.max(buys, sells), directional = buys + sells;
  const pct = directional ? Math.round(dom / directional * 100) : 0;
  if (buys === sells || dom < MIN_AGREEING) return { direction:"NEUTRAL", pct, buys, sells };
  return { direction: buys > sells ? "BUY" : "SELL", pct, buys, sells };
}

/**
 * Convergence uses independent evidence families rather than treating every
 * indicator as an independent vote. Require broad agreement plus matching
 * trend and momentum families; price-action signals can veto a crowded setup.
 */
function calcConvergenceConsensus(strategies: Sig[]): { direction: "BUY"|"SELL"|"NEUTRAL"; pct: number; buys: number; sells: number } {
  const base = calcConsensus(strategies);
  const active = strategies.filter(s => s.signal !== "NEUTRAL").length;
  if (base.direction === "NEUTRAL" || active < 6 || base.pct < 70) {
    return { ...base, direction: "NEUTRAL" };
  }
  const directionOf = (ids: string[], minVotes: number): "BUY" | "SELL" | "NEUTRAL" => {
    const group = strategies.filter(s => ids.includes(s.id) && s.signal !== "NEUTRAL");
    const buy = group.filter(s => s.signal === "BUY").length;
    const sell = group.length - buy;
    const dominant = Math.max(buy, sell);
    if (group.length < minVotes || dominant / group.length < 0.67 || buy === sell) return "NEUTRAL";
    return buy > sell ? "BUY" : "SELL";
  };
  const trend = directionOf(["trend_following", "adx_trend", "market_structure"], 2);
  const momentum = directionOf(["macd_crossover", "stochastic", "momentum_roc", "rsi_divergence"], 2);
  const priceAction = directionOf(["breakout", "support_resistance", "pivot_bounce", "fibonacci", "candlestick"], 2);
  if (trend === "NEUTRAL" || momentum === "NEUTRAL" || trend !== momentum || trend !== base.direction) {
    return { ...base, direction: "NEUTRAL" };
  }
  if (priceAction !== "NEUTRAL" && priceAction !== trend) return { ...base, direction: "NEUTRAL" };
  return { ...base, direction: trend };
}

/** Do not enter directly into the nearest prior-session pivot against the trade. */
function nearOpposingPivot(data: any, dir: "BUY" | "SELL"): number | null {
  const atr = Number(data?.ATR), price = Number(data?.price), pivots = data?.PIVOTS;
  if (!(atr > 0) || !Number.isFinite(price) || !pivots) return null;
  const candidates = dir === "BUY" ? [pivots.r1, pivots.r2, pivots.r3] : [pivots.s1, pivots.s2, pivots.s3];
  const ahead = candidates.map(Number).filter(x => Number.isFinite(x) && (dir === "BUY" ? x > price : x < price));
  if (!ahead.length) return null;
  const distance = Math.min(...ahead.map(x => Math.abs(x - price)));
  return distance <= atr * 0.45 ? distance / atr : null;
}

function closedBarAgeMs(data: any, tfMin: number): number {
  const last = data?.candles?.[data.candles.length - 1];
  if (!last || !Number.isFinite(Number(last.time))) return Infinity;
  return Date.now() - (Number(last.time) * 1000 + tfMin * 60_000);
}

// ─── Economic News Fetcher (cached 30 min) ───────────────────────────
interface NewsEvent { currency: string; title: string; impact: string; time: string; forecast: string; previous: string; actual: string; minutesUntil: number | null }

const PAIR_CURRENCIES: Record<string, string[]> = {
  EURUSD: ["EUR", "USD"], USDJPY: ["USD", "JPY"], GBPUSD: ["GBP", "USD"], GBPJPY: ["GBP", "JPY"],
  USDCHF: ["USD", "CHF"], AUDUSD: ["AUD", "USD"], NZDUSD: ["NZD", "USD"], USDCAD: ["USD", "CAD"],
  EURGBP: ["EUR", "GBP"], EURJPY: ["EUR", "JPY"], EURCHF: ["EUR", "CHF"], AUDCAD: ["AUD", "CAD"],
  // Metals, crypto, oil and the Dow are USD-priced: USD releases move them.
  XAUUSD: ["USD"], XAGUSD: ["USD"], BTCUSD: ["USD"], ETHUSD: ["USD"], USOIL: ["USD", "CAD"], US30: ["USD"],
};

// Raw news cache (single fetch, filter per-pair)
let rawNewsCache: { items: any[]; ts: number } | null = null;
const RAW_NEWS_TTL = 30 * 60 * 1000; // 30 minutes

async function fetchEconomicNews(pair: string): Promise<NewsEvent[]> {
  const related = PAIR_CURRENCIES[pair] ?? [];
  try {
    // Use cached raw news if fresh
    if (!rawNewsCache || Date.now() - rawNewsCache.ts > RAW_NEWS_TTL) {
      const url = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return [];
      rawNewsCache = { items: await res.json() as any[], ts: Date.now() };
      console.log(`[TelegramBot] Economic news fetched from API (${rawNewsCache.items.length} events)`);
    } else {
      console.log(`[TelegramBot] Economic news from cache (${Math.round((Date.now()-rawNewsCache.ts)/60000)}m old)`);
    }

    const now = new Date();
    return rawNewsCache.items
      .filter((e:any) =>
        (e.impact === "High" || e.impact === "Medium") &&
        related.includes(e.country)
      )
      .map((e:any) => {
        const whenMs = Date.parse(e.date);
        const minutesUntil = Number.isNaN(whenMs) ? null : Math.round((whenMs - now.getTime()) / 60000);
        return {
          currency: e.country, title: e.title, impact: e.impact,
          time: e.time, forecast: e.forecast||"—", previous: e.previous||"—", actual: e.actual||"لم يُعلن",
          minutesUntil,
        };
      })
      .filter((e:any) => e.minutesUntil === null ? true : Math.abs(e.minutesUntil) < 12 * 60)
      .sort((a:any,b:any) => (a.minutesUntil ?? 1e9) - (b.minutesUntil ?? 1e9))
      .slice(0, 6);
  } catch { return []; }
}

// ─── AI Runner (5 models — matches platform) ──────────────────────────
export async function runAI(pair: string, tf: string, d: Awaited<ReturnType<typeof fetchMarket>>, news: NewsEvent[] = [], chart: Buffer | null = null, htfBias = "") {
  const buySigs  = d.strategies.filter(s=>s.signal==="BUY").length;
  const sellSigs = d.strategies.filter(s=>s.signal==="SELL").length;
  const avgStr   = Math.round(
    d.strategies.filter(s=>s.signal!=="NEUTRAL").reduce((a,s)=>a+s.strength,0) /
    (d.strategies.filter(s=>s.signal!=="NEUTRAL").length || 1)
  );

  // Build news context (same as router.ts)
  const newsContext = news.length > 0
    ? `\n\n📰 الأخبار الاقتصادية ذات الصلة:\n` +
      news.map(e=>`• ${e.impact==="High"?"🔴":"🟡"} ${e.currency} | ${e.title} | توقعات: ${e.forecast} | سابق: ${e.previous} | فعلي: ${e.actual}`).join("\n") +
      "\n⚠️ مهم: راعِ هذه الأخبار عند تحديد مستوى المخاطرة."
    : "";

  const ctx = `تحليل زوج ${pair} — الإطار الزمني: ${tf}
السعر الحي لحظة التحليل: ${typeof (d as any).livePrice === "number" ? `${d.fmt((d as any).livePrice)} (${(d as any).liveSource}, ${new Date((d as any).liveAt).toISOString().slice(11, 19)} UTC)` : "غير متاح"}
إغلاق آخر شمعة: ${d.fmt(d.price)}
مصدر البيانات: ${(d as any).dataSource} — آخر شمعة مغلقة ${d.datetime} UTC${(d as any).poorData ? ` — ⚠️ بيانات غير صالحة: ${(d as any).qualityNote}، المؤشرات لا تمثل السوق الحي → الجواب HOLD` : ""}

📊 المؤشرات التقنية:
• RSI(14): ${d.RSI.toFixed(1)} ${d.RSI<30?"(ذروة بيع ⚠️)":d.RSI>70?"(ذروة شراء ⚠️)":"(محايد)"}
• MACD: ${d.fmt(d.MACD.macd)} | Signal: ${d.fmt(d.MACD.signal)} | ${d.MACD.macd>d.MACD.signal?"📈 صاعد":"📉 هابط"}
• SMA20: ${d.fmt(d.SMA20)} ${d.price>d.SMA20?"✅ فوق":"❌ تحت"} | SMA50: ${d.fmt(d.SMA50)} ${d.price>d.SMA50?"✅ فوق":"❌ تحت"}${d.SMA200?` | SMA200: ${d.fmt(d.SMA200)} ${d.price>d.SMA200?"✅ فوق":"❌ تحت"}`:" | SMA200: بيانات غير كافية"}
• BB: أعلى ${d.fmt(d.BB.upper)} | وسط ${d.fmt(d.BB.middle)} | أسفل ${d.fmt(d.BB.lower)}
• ATR(14): ${d.fmt(d.ATR)}
• Stochastic(14,3): %K=${d.STOCH.k.toFixed(1)} %D=${d.STOCH.d.toFixed(1)} | Williams %R: ${d.WILLR.toFixed(1)}
• ADX(14): ${d.ADX.adx.toFixed(1)} (+DI ${d.ADX.pdi.toFixed(1)} / -DI ${d.ADX.mdi.toFixed(1)}) ${d.ADX.adx > 25 ? "اتجاه واضح" : "سوق جانبي/ضعيف"}
• Pivot ${(d.PIVOTS as any).basis === "prevDay" ? "(اليوم السابق)" : "(تقريبي — لا يوم سابق كامل في النافذة)"}: P=${d.fmt(d.PIVOTS.pivot)} | R1=${d.fmt(d.PIVOTS.r1)} R2=${d.fmt(d.PIVOTS.r2)} | S1=${d.fmt(d.PIVOTS.s1)} S2=${d.fmt(d.PIVOTS.s2)}
${htfBias ? `• ${htfBias.replace(/<[^>]+>/g, "")}\n` : ""}• تكلفة السبريد التقريبية: ${(() => { const c = spreadCostPct(pair, d.ATR); return c === null ? "غير معروفة" : `${c.toFixed(0)}% من وقف 1.5×ATR`; })()}

🕯️ آخر 5 شموع مغلقة (O/H/L/C):
${d.candles.slice(-5).map((c: any, i: number) => `  ${i + 1}. ${d.fmt(c.open)} / ${d.fmt(c.high)} / ${d.fmt(c.low)} / ${d.fmt(c.close)}`).join("\n")}

🎯 إشارات الاستراتيجيات (${buySigs} شراء / ${sellSigs} بيع / ${d.strategies.length-buySigs-sellSigs} محايد):
${d.strategies.map(s=>`• ${s.emoji} ${s.name}: ${s.signal==="BUY"?"🟢 BUY":s.signal==="SELL"?"🔴 SELL":"🟡 NEUTRAL"} (قوة: ${s.strength}%) — ${s.desc}`).join("\n")}
متوسط قوة الإشارة: ${avgStr}%

🔍 الفلاتر (${d.filters.filter(f=>f.passed).length}/${d.filters.length} اجتازت):
${d.filters.map(f=>`• ${f.emoji} ${f.name}: ${f.passed?"✅":"⚠️"} — ${f.desc}`).join("\n")}${newsContext}${(d as any).proReport ? `\n\n${proReportText((d as any).proReport)}` : ""}${(d as any).reading ? `\n\n${readingText((d as any).reading, PAIRS[pair]?.decimals ?? 5)}` : ""}`;

  const sys = `أنت محلل أسواق مالية خبير متخصص في الفوركس والذهب والعملات الرقمية. ستحصل على تحليل شامل يتضمن مؤشرات تقنية + إشارات من ${d.strategies.length} استراتيجية + نتائج ${d.filters.length} فلاتر تأكيد${news.length>0?" + أخبار اقتصادية":""}.

مهمتك: دمج جميع هذه المعطيات وإعطاء توصية نهائية متكاملة مع الالتزام بالقواعد التالية:
1. توافق الاستراتيجيات (هل الأغلبية تشير لنفس الاتجاه؟)
2. الفلاتر (هل التوقيت والتقلب والاتجاه الرئيسي مناسبان؟)
3. قوة الإشارة الإجمالية
4. 🏛️ قاعدة حتمية: إذا كان السعر عند دعم متكرر → لا تُعطِ SELL. إذا كان عند مقاومة متكررة → لا تُعطِ BUY.
${news.some(e=>e.impact==="High")?"5. 📰 هناك أخبار عالية التأثير قريبة → ارفع مستوى المخاطرة وقلّل الثقة.":""}
6. 📐 المستويات: رقم واحد لكل حقل (لا نطاقات ولا نص). في الشراء: الوقف < الدخول < الهدف، وفي البيع العكس. الوقف لا يقل عن 1×ATR (ATR = ${d.fmt(d.ATR)}) والعائد:المخاطرة 1.5 على الأقل؛ إن تعذّر ذلك فأجب HOLD.
7. إذا كانت الإشارات متعارضة فالجواب الصحيح HOLD — لا تختر اتجاهاً لمجرد وجود أغلبية ضئيلة.
8. 📑 إذا وُجد "التقرير الفني الاحترافي للمنصة" (الإطار الأعلى + الحالي + الأدنى، البنية، خطوط الاتجاه، المستويات، الخطة): راجعه كمحلل أول — أكّد اتجاه خطته بنفس مستوياتها أو أعد HOLD مع السبب. لا تعطِ صفقة تصطدم بمستوى قوي أو خط اتجاه قريب أمامها.
9. 📐 "قراءة السوق" (مستويات دعم/مقاومة إحصائية بدرجات A/B + القيم المتطرفة) سياق وصفي قِيس ولم يُظهر أفضلية في الفوركس: ضع الوقف خلف مستوى حقيقي منها والهدف عند المستوى التالي، ولا تجعل القيم المتطرفة أو ملامسة المستوى وحدها سبباً لإشارة أو لرفع الثقة.

يجب أن ترد فقط بتنسيق JSON صحيح:
{"signal":"BUY"|"SELL"|"HOLD","confidence":0-100,"reasoning":"تحليل 3-4 جمل يذكر الاستراتيجيات والفلاتر والأخبار","entryZone":"مستوى الدخول","stopLoss":"وقف الخسارة","takeProfit":"جني الأرباح","risk":"LOW"|"MEDIUM"|"HIGH"}

لا تُرجع أي نص خارج JSON. هذا تحليل تعليمي فقط.`;

  // Chart-reading instructions (only for models that actually receive the image).
  const visionSys = sys.replace(
    `يجب أن ترد فقط بتنسيق JSON صحيح:`,
    `📸 مرفق لقطة حيّة للشارت (نفس الشموع المغلقة التي حُسبت منها المؤشرات): شموع + SMA20 (برتقالي) + SMA50 (أزرق) + SMA200 (بنفسجي) + بولينجر (رمادي منقّط) + خطوط Pivot/R1/S1 إن وُجدت، وتحتها RSI(14) ثم MACD.
اعمل بالترتيب:
أ) اقرأ الشارت بصرياً بشكل مستقل قبل الأرقام: الاتجاه وبنية القمم والقيعان، أين السعر من المتوسطات والبولينجر، مستويات دعم/مقاومة ظاهرة، نماذج سعرية أو شموع انعكاسية، حالة RSI وMACD.
ب) قارن قراءتك البصرية بمخرجات المؤشرات والاستراتيجيات والفلاتر أدناه: أين تتفق وأين تتناقض؟
ج) أصدر القرار. إذا ناقض الشارتُ المؤشرات بوضوح فالقرار HOLD.

يجب أن ترد فقط بتنسيق JSON صحيح:`,
  ).replace(
    `"risk":"LOW"|"MEDIUM"|"HIGH"}`,
    `"risk":"LOW"|"MEDIUM"|"HIGH","chartReading":"ما تراه في الشارت في جملتين","chartAgrees":true|false}`,
  );

  // Binary-options mode: each model also proposes the expiry (in candles).
  let sysUsed = sys, visionUsed = visionSys;
  if ((d as any).binary) {
    const addField = (t: string) => t.replace(`"risk":"LOW"|"MEDIUM"|"HIGH"`, `"risk":"LOW"|"MEDIUM"|"HIGH","expiryCandles":2-30`);
    const rule = `\n8. 🎰 هذه إشارة خيارات ثنائية على إطار ${tf}: حدّد "expiryCandles" = عدد الشموع (2-30) التي يُرجَّح أن يبقى خلالها السعر في اتجاه قرارك حتى الانتهاء، بناءً على قوة الزخم وبُعد أقرب دعم/مقاومة في الاتجاه المعاكس. لا تُطل المدة إذا كان مستوى معاكس قريباً.`;
    sysUsed = addField(sys).replace(`7. إذا كانت الإشارات متعارضة`, `${rule.trim()}\n7. إذا كانت الإشارات متعارضة`);
    visionUsed = addField(visionSys).replace(`7. إذا كانت الإشارات متعارضة`, `${rule.trim()}\n7. إذا كانت الإشارات متعارضة`);
  }

  // ── 5 providers — same as platform ─────────────────────────────────
  const providers: AIProvider[] = ["claude","gpt4","gemini","geminiPro","deepseek"];
  const settled = await Promise.allSettled(
    providers.map(async p => {
      const name = PROVIDER_CONFIGS[p].name;
      const icon = PROVIDER_CONFIGS[p].icon;
      if (!isProviderAvailable(p)) {
        return { provider:p, name, icon, signal:"ERROR", confidence:0, reasoning:"المزود غير متاح", entry:"—", sl:"—", tp:"—", risk:"—", sawChart:false, chartReading:"", chartAgrees:null };
      }
      try {
        // Vision models get the chart + chart-reading instructions. If the image
        // could not be delivered, callProviderVision falls back to text-only and
        // sawImage=false — its "chartReading" is then discarded below.
        const res = await callProviderVision(p, chart ? visionUsed : sysUsed, ctx, chart);
        const clean = res.content.replace(/```json\n?|```\n?/g,"").trim();
        const j = JSON.parse(clean.slice(clean.indexOf("{"), clean.lastIndexOf("}")+1));
        const sig = ["BUY","SELL","HOLD"].includes(j.signal) ? j.signal : "HOLD";
        return { provider:p, name, icon,
          signal:sig, confidence:Math.min(100,Math.max(0,Number(j.confidence)||50)),
          reasoning:j.reasoning||"—", entry:j.entryZone||"—", sl:j.stopLoss||"—", tp:j.takeProfit||"—", risk:j.risk||"MEDIUM",
          sawChart: res.sawImage,
          chartReading: res.sawImage ? String(j.chartReading || "") : "",
          chartAgrees: res.sawImage && typeof j.chartAgrees === "boolean" ? j.chartAgrees : null,
          expiryCandles: Number.isFinite(Number(j.expiryCandles)) ? Math.round(Number(j.expiryCandles)) : null };
      } catch (err: any) {
        console.error(`[TelegramBot] ${name} error:`, err.message);
        return { provider:p, name, icon, signal:"ERROR", confidence:0, reasoning:"", entry:"—", sl:"—", tp:"—", risk:"—", sawChart:false, chartReading:"", chartAgrees:null };
      }
    })
  );
  return settled.map(r => r.status==="fulfilled" ? r.value : { name:"—", icon:"⚠️", signal:"ERROR", confidence:0, reasoning:"", entry:"—", sl:"—", tp:"—", risk:"—" });
}

// ─── Message Builders ─────────────────────────────────────────────────
function sigIcon(s:"BUY"|"SELL"|"NEUTRAL") {
  return s==="BUY"?"🟢 شراء":s==="SELL"?"🔴 بيع":"🟡 محايد";
}

/**
 * Manual forex analysis with a professional report: the FINAL DECISION first,
 * then the top-down report (higher → selected → lower frame, structure,
 * trendlines, levels, scenarios), then a header for the indicator details.
 * Returns [] when there is no report (binary mode, auto-scans).
 */
function proTopLines(pair: string, d: any, aiResults: any[], news: NewsEvent[]): string[] {
  const r: ProReport | undefined = d?.proReport;
  if (!r || d?.binary) return [];
  const rec = computeRecommendation(pair, d, aiResults, news);
  const pl = r.plan, f = (v: number) => d.fmt(v);
  const answered = aiResults.filter((x: any) => ["BUY", "SELL", "HOLD"].includes(x.signal));
  const lim = pl.entryType === "pullback";
  const hq = pl.highAccuracy ? " 🎯 <b>دقة عالية</b>" : "";
  const head = (rec.dir === "BUY" ? (pl.pending ? "🟢 <b>شراء معلّق (Buy Stop)</b>" : lim ? "🟢 <b>شراء عند الارتداد (Buy Limit)</b>" : "🟢 <b>شراء</b>")
    : rec.dir === "SELL" ? (pl.pending ? "🔴 <b>بيع معلّق (Sell Stop)</b>" : lim ? "🔴 <b>بيع عند الارتداد (Sell Limit)</b>" : "🔴 <b>بيع</b>") : "🟡 <b>انتظار — لا صفقة الآن</b>")
    + (rec.dir !== "HOLD" ? hq : "");
  const out: string[] = [
    ``,
    `<b>━━ 🏁 القرار النهائي ${answered.length ? "(التقرير الفني + تأكيد AI)" : "(تحليل فني احترافي)"} ━━</b>`,
    rec.dir === "HOLD" && pl.grade !== "—" && rec.blockers.length
      ? `${head}\n<i>الإعداد الفني نفسه جيد (تقييم ${pl.grade}، تلاقي ${pl.confluence}%) لكن الدخول ممنوع الآن للسبب التالي:</i>`
      : `${head}${pl.grade !== "—" ? ` | تقييم <b>${pl.grade}</b> · تلاقي ${pl.confluence}%` : ""}`,
  ];
  if (rec.dir === "HOLD") out.push(`⛔ <i>${escHtml(rec.blockers[0] ?? pl.entryLabel)}</i>`);
  if (pl.sl !== null && pl.tps.length) {
    if (rec.dir === "HOLD" && pl.action !== "WAIT") out.push(`<i>الخطة الفنية المقترحة (لم تُعتمد):</i>`);
    out.push(`🎯 ${escHtml(pl.entryLabel)}`);
    out.push(`🛑 وقف الخسارة <code>${f(pl.sl)}</code>`);
    out.push(pl.tps.map((t, i) => `✅ TP${i + 1} <code>${f(t.price)}</code> (${t.rr.toFixed(1)}R)`).join(" | "));
    out.push(`🚫 ${escHtml(pl.invalidation)}`);
  } else if (rec.dir !== "HOLD") out.push(`🎯 ${escHtml(pl.entryLabel)}`);
  if (pl.pros.length) out.push(`<b>مع:</b> ${pl.pros.slice(0, 5).map(escHtml).join(" • ")}`);
  if (pl.cons.length) out.push(`<b>ضد:</b> ${pl.cons.slice(0, 5).map(escHtml).join(" • ")}`);
  if (answered.length) {
    const want = pl.action === "WAIT" ? null : pl.action;
    const agree = want ? answered.filter((x: any) => x.signal === want).length : 0;
    out.push(`🤖 AI: ${want ? `${agree}/${answered.length} يؤكد الخطة` : `الخطة انتظار — AI لا يفتح صفقة وحده`} (${answered.map((x: any) => `${x.icon ?? ""}${x.signal === "BUY" ? "🟢" : x.signal === "SELL" ? "🔴" : "🟡"}`).join(" ")})`);
  }
  if (pl.grade !== "—") out.push(edgeLine(edgeCell(pair, r.tf, pl.grade), "forex"));
  out.push(`📝 <i>${escHtml(r.summary)}</i>`);
  // ── the report ─────────────────────────────────────────────
  out.push(``, `<b>━━ 📑 التقرير الفني: الأعلى ← الحالي ← الأدنى ━━</b>`);
  for (const t of r.timeframes)
    out.push(`${t.trend === 1 ? "📈" : t.trend === -1 ? "📉" : "↔️"} <b>${t.role ? `${t.role} ` : ""}${t.tf}</b>: ${t.trendLabel} ${t.strength} — ${escHtml(t.structure)} | RSI ${t.rsi.toFixed(0)} | ADX ${t.adx.toFixed(0)} | MACD ${t.macd}`);
  out.push(`🏗️ ${escHtml(r.structure.phase)} — ${escHtml(r.structure.event)}`);
  for (const tl of r.trendlines) out.push(`📐 ${escHtml(tl.label)}: الآن <code>${f(tl.now)}</code> (${tl.touches} لمسات${tl.broken ? (tl.brokeBarsAgo ? `، كُسر قبل ${tl.brokeBarsAgo} شمعة` : "، كُسر على الشمعة الأخيرة") : ""})`);
  const lv = (l: ProReport["supports"][number]) => `<code>${f(l.price)}</code> ${"★".repeat(l.strength)} ${escHtml(l.kinds.slice(0, 2).join("، "))}`;
  if (r.resistances.length) out.push(`🔴 <b>مقاومات:</b> ${r.resistances.slice(0, 3).map(lv).join(" | ")}`);
  if (r.supports.length) out.push(`🟢 <b>دعوم:</b> ${r.supports.slice(0, 3).map(lv).join(" | ")}`);
  for (const [i, sc] of [r.primary, r.alternative].entries()) if (sc)
    out.push(`${i === 0 ? "①" : "②"} <b>${escHtml(sc.title)}</b>: ${escHtml(sc.trigger)} → ${escHtml(sc.targets)} <i>(إلغاء: ${escHtml(sc.invalidation)})</i>`);
  out.push(`🌊 ${r.volatility.regime} — ATR <code>${f(r.volatility.atr)}</code>${r.volatility.adrUsedPct !== null ? ` — قطع ${r.volatility.adrUsedPct}% من مداه اليومي` : ""}`);
  for (const x of r.risks) out.push(`⚠️ ${escHtml(x)}`);
  out.push(...readingLines(d));
  out.push(`<i>التقييم A/B/C = تلاقي العوامل، وليس احتمال ربح مضموناً. مخاطرة 1–2% من الرصيد.</i>`);
  return out;
}

/** Compact Telegram block of the descriptive market reading (statistical MTF S/R + extremes). */
function readingLines(d: any): string[] {
  const r: MarketReading | null | undefined = d?.reading;
  if (!r) return [];
  const f = (v: number) => d.fmt(v);
  const tr = (t: string) => (t === "UP" ? "📈" : t === "DOWN" ? "📉" : t === "RANGE" ? "↔️" : "—");
  const out = [``, `<b>━━ 📐 قراءة السوق (${r.tfs.join(" / ")}) — وصفية، ليست إشارة ━━</b>`,
    `🧭 بنية القمم/القيعان: ${r.trendByTf.map(t => `${t.tf} ${tr(t.trend)}`).join(" · ")}`];
  const lv = (x: MarketReading["levels"][number]) => `<code>${f(x.price)}</code> ${x.tf} <b>${x.tier}</b> (z=${x.z}، ${x.distAtr} ATR)`;
  const res = r.levels.filter(x => x.side === "resistance").sort((a, b) => a.price - b.price).slice(0, 3);
  const sup = r.levels.filter(x => x.side === "support").sort((a, b) => b.price - a.price).slice(0, 3);
  out.push(res.length ? `🔴 مقاومات إحصائية: ${res.map(lv).join(" | ")}` : `🔴 لا مقاومة ذات دلالة قريبة`);
  out.push(sup.length ? `🟢 دعوم إحصائية: ${sup.map(lv).join(" | ")}` : `🟢 لا دعم ذو دلالة قريب`);
  if (r.atLevel) out.push(`🎯 آخر شمعة تلامس ${r.atLevel.side === "support" ? "دعم" : "مقاومة"} ${r.atLevel.tf} درجة ${r.atLevel.tier}`);
  const hot = r.extremes.filter(e => e.state);
  out.push(hot.length
    ? `🌡️ قيم متطرفة: ${hot.map(e => `${escHtml(e.label)} ${escHtml(e.value)} (${e.state === "oversold" ? "تشبع بيعي" : "تشبع شرائي"})`).join(" • ")}`
    : `🌡️ لا قيم متطرفة حالياً`);
  out.push(`<i>ℹ️ قيست على 23 زوجاً: المستويات والقيم المتطرفة لا تعطي أفضلية فوركس وحدها — للسياق وأماكن الوقف/الهدف فقط.</i>`);
  return out;
}

function buildQuickMsg(pair: string, tf: string, d: Awaited<ReturnType<typeof fetchMarket>>, news: NewsEvent[] = [], journalLine = "", header = "") {
  const p = PAIRS[pair];
  if ((d as any).proReport && !(d as any).binary) {
    // ONE result: the final decision and the professional report — no second
    // verdict from the 16 strategies / filters.
    return [
      ...(header ? [header] : []),
      `${p.flag} <b>${p.label}</b> | <code>${tf}</code>`,
      priceLine(d),
      dataLine(d),
      ...proTopLines(pair, d, [], news),
      ...(journalLine ? [``, journalLine] : []),
      ``,
      `<i>⚠️ للأغراض التعليمية فقط</i>`,
    ].join("\n");
  }
  const buys  = d.strategies.filter(s=>s.signal==="BUY").length;
  const sells = d.strategies.filter(s=>s.signal==="SELL").length;
  const neutrals = d.strategies.length - buys - sells;
  const cons  = buys>sells?"🟢 شراء":sells>buys?"🔴 بيع":"🟡 محايد";
  return [
    ...(header ? [header] : []),
    `${p.flag} <b>${p.label}</b> | <code>${tf}</code>`,
    priceLine(d),
    dataLine(d),
    ...proTopLines(pair, d, [], news),
    ``,
    `<b>━━ 📊 المؤشرات ━━</b>`,
    `RSI <code>${d.RSI.toFixed(1)}</code> ${d.RSI<30?"🔴 ذروة بيع":d.RSI>70?"🟢 ذروة شراء":"⚪ محايد"}`,
    `MACD ${d.MACD.macd>d.MACD.signal?"✅ صاعد":"❌ هابط"} | BB ${d.price<d.BB.lower?"↓ أسفل":d.price>d.BB.upper?"↑ أعلى":"↔ داخل"} النطاق`,
    `SMA20 <code>${d.fmt(d.SMA20)}</code>${d.price>d.SMA20?" ✅":" ❌"}  SMA50 <code>${d.fmt(d.SMA50)}</code>${d.price>d.SMA50?" ✅":" ❌"}`,
    d.SMA200?`SMA200 <code>${d.fmt(d.SMA200)}</code>${d.price>d.SMA200?" ✅":" ❌"}`:`SMA200 —`,
    `ATR <code>${d.fmt(d.ATR)}</code>`,
    ``,
    `<b>━━ 🎯 الاستراتيجيات (${buys}🟢 ${sells}🔴 ${neutrals}🟡) ━━</b>`,
    ...d.strategies.map(s=>`${s.emoji} <b>${s.name}</b>: ${sigIcon(s.signal)}${s.signal!=="NEUTRAL"?` <code>${s.strength}%</code>`:""}\n   <i>${escHtml(s.desc)}</i>`),
    ``,
    `<b>━━ 🔍 الفلاتر ━━</b>`,
    ...d.filters.map(f=>`${f.passed?"✅":"⚠️"} ${f.emoji} <b>${f.name}</b>: <i>${escHtml(f.desc)}</i>`),
    ``,
    `┌──────────────────────────┐`,
    `│  توافق الاستراتيجيات: ${cons.padEnd(8)}│`,
    `└──────────────────────────┘`,
    ...buildRecommendation(pair, d, [], news),
    ...(journalLine ? [journalLine] : []),
    ``,
    `<i>⚠️ للأغراض التعليمية فقط</i>`,
  ].join("\n");
}

// ─── Long-message delivery ────────────────────────────────────────────
// Telegram rejects messages over 4096 chars; a full AI analysis (15 strategies,
// 5 models with chart readings, final decision) can exceed that. Split on line
// boundaries (every line carries its own balanced HTML tags) and send in order;
// the first part may replace a "loading…" message, the keyboard goes on the last.
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function splitForTelegram(text: string, limit = 3900): string[] {
  const out: string[] = [];
  let cur = "";
  for (const raw of text.split("\n")) {
    const line = raw.length > limit ? raw.slice(0, limit) : raw;
    if (cur && cur.length + 1 + line.length > limit) { out.push(cur); cur = line; }
    else cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}

async function deliverLong(
  bot: TelegramBot, chatId: number, text: string,
  opts: { replyMarkup?: TelegramBot.InlineKeyboardMarkup; editMessageId?: number } = {},
): Promise<void> {
  const parts = splitForTelegram(text);
  for (let i = 0; i < parts.length; i++) {
    const extra: any = { parse_mode: "HTML" };
    if (i === parts.length - 1 && opts.replyMarkup) extra.reply_markup = opts.replyMarkup;
    if (i === 0 && opts.editMessageId) {
      await withPlainFallback(parts[0], extra, (t, x) => bot.editMessageText(t, { chat_id: chatId, message_id: opts.editMessageId, ...x }));
    } else {
      await sendHtmlSafe(bot, chatId, parts[i], extra);
    }
  }
}

/** Telegram rejected our HTML markup ("can't parse entities")? */
function isParseError(e: any): boolean {
  return /can't parse entities|unsupported start tag|can't find end tag|unexpected end tag/i.test(String(e?.message ?? e));
}
/** HTML → plain text: drop tags, decode the entities escHtml produces. */
function stripHtml(t: string): string {
  return t.replace(/<\/?(?:b|i|u|s|code|pre|a|blockquote|tg-spoiler)(?:\s[^<>]*)?>/gi, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
}
/**
 * Run an HTML send; if Telegram refuses the markup, resend the same content as
 * plain text so a signal is NEVER lost (previously only the chart photo arrived).
 */
async function withPlainFallback<T>(text: string, extra: any, send: (t: string, x: any) => Promise<T>): Promise<T> {
  try {
    return await send(text, extra);
  } catch (e: any) {
    if (!isParseError(e)) throw e;
    console.warn("[Telegram] HTML rejected, resending as plain text:", String(e?.message ?? e).slice(0, 160));
    const { parse_mode: _pm, ...rest } = extra ?? {};
    return await send(stripHtml(text), rest);
  }
}
function sendHtmlSafe(bot: TelegramBot, chatId: number, text: string, extra: any = {}) {
  return withPlainFallback(text, { parse_mode: "HTML", ...extra }, (t, x) => bot.sendMessage(chatId, t, x));
}

/** One line describing where the candles came from and whether they are usable. */
function dataLine(d: any): string {
  const src = d.dataSource || "?";
  return d.poorData
    ? `📡 البيانات: <code>${src}</code> ⚠️ <b>غير صالحة</b> (${escHtml(d.qualityNote ?? "")}) — لا يُعتمد عليها`
    : `📡 البيانات: <code>${src}</code> ✅`;
}

/** AI text is untrusted: escape it before embedding in Telegram HTML. */
function escHtml(t: string): string {
  return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Snapshot of the live chart (same closed candles as the indicators); null if unavailable. */
async function renderPairChart(pair: string, tf: string, d: Awaited<ReturnType<typeof fetchMarket>>): Promise<Buffer | null> {
  const p = PAIRS[pair];
  const levels: { price: number; label: string; color: string }[] = [];
  const pv: any = d.PIVOTS;
  if (pv && pv.basis === "prevDay") {
    levels.push({ price: pv.r1, label: "R1", color: "#ef5350" }, { price: pv.pivot, label: "Pivot", color: "#fbc02d" }, { price: pv.s1, label: "S1", color: "#26a69a" });
  }
  return renderChartSnapshot({ title: `${p.label} · ${tf}`, candles: d.candles, decimals: p.decimals, levels });
}

async function sendChartPhoto(bot: TelegramBot, chatId: number, png: Buffer | null, caption: string): Promise<void> {
  if (!png) return;
  try {
    await bot.sendPhoto(chatId, png, { caption }, { filename: "chart.png", contentType: "image/png" });
  } catch (err: any) { console.warn("[TelegramBot] sendPhoto failed:", err.message); }
}

// ─── AI consensus = the FINAL decision ───────────────────────────────
// Every model that answered casts one vote (BUY / SELL / HOLD — "wait" is a
// vote too). The answer with the MOST votes wins (plurality); a tie at the top
// means no clear agreement → "SPLIT" (treated as wait). Each model has already
// seen ALL the indicator/strategy/filter data (and the chart, if it has vision),
// so this is where everything converges.
// aiConsensus + firstNumber now live in hayo/ai-consensus.ts (shared verbatim
// with the web page so both surfaces vote identically) — imported above.

const MIN_RR = 1.5;          // minimum reward:risk for levels we publish
/** Direction of the higher-timeframe bias line built by computeHtfBias: 1 up, -1 down, 0 flat/unknown. */
function htfDirOf(text: unknown): 1 | -1 | 0 {
  const t = String(text ?? "");
  return t.includes("📈 صاعد") ? 1 : t.includes("📉 هابط") ? -1 : 0;
}
// MIN_AI_ANSWERS now lives in hayo/ai-consensus.ts (shared with the web) — imported above.
// Spread cost (% of a 1.5×ATR stop) at which a trade is blocked. Env-tunable;
// HAYO_COST_BLOCK_PCT=0 disables the gate (the cost line is still shown).
const COST_BLOCK_PCT = Number(process.env.HAYO_COST_BLOCK_PCT ?? 25);
// TYPICAL_SPREAD is close to raw-ECN pricing; a standard retail account (e.g.
// XM Standard) pays more, and much more outside London/New York. The forex
// gate uses a realistic estimate so no signal is sent that the MT4 EA would
// refuse (its limit is the same 25% of the stop) or that starts deep in loss.
const SPREAD_MULT = Number(process.env.HAYO_SPREAD_MULT ?? 1.25);
const SPREAD_MULT_OFF_HOURS = Number(process.env.HAYO_SPREAD_MULT_OFF_HOURS ?? 1.8);
function expectedSpread(pair: string, at = Date.now()): number | null {
  const sp = TYPICAL_SPREAD[pair];
  if (!sp) return null;
  const h = new Date(at).getUTCHours();
  return sp * (h >= 7 && h < 21 ? SPREAD_MULT : SPREAD_MULT_OFF_HOURS);   // London + New York vs. Asia / rollover
}

interface Recommendation {
  decision?: TechDecision;              // the platform's final technical decision (calibrated or agreement)
  dir: "BUY" | "SELL" | "HOLD";
  conf: number;
  entry: number; sl: number; tp: number; rr: number;
  levelsFrom: "AI" | "ATR" | "PRO" | "";
  pro?: ProReport;                      // professional report that produced this decision (manual forex analysis)
  reasons: string[];
  blockers: string[];
  tech?: TechVerdict;
  costPct: number | null;
  expiry?: number;                          // binary: expiry in candles
  expiryFrom?: "AI" | "ADX" | "fixed" | "model";
}

// Deterministic FINAL recommendation — strategies + trend filter + AI majority,
// then hard safety gates (AI majority, minimum confidence, spread cost, news),
// then validated levels (correct side, R:R ≥ 1.5, else ATR-based).
export function computeRecommendation(
  pair: string,
  d: Awaited<ReturnType<typeof fetchMarket>>,
  aiResults: any[],
  news: NewsEvent[] = [],
  opts: { minAgreement?: number; tf?: string } = {},
): Recommendation {
  // ONE technical decision for the bot and the web page (hayo/tech-verdict.ts):
  // regime-weighted strategy families, filters as real gates, trend + HTF.
  const danger = news.find(e => e.impact === "High" && e.minutesUntil !== null && Math.abs(e.minutesUntil) <= 15);
  const vin: VerdictInput = {
    strategies: d.strategies as Sig[], filters: d.filters as any[], adx: (d as any).ADX ?? null,
    htfDir: htfDirOf((d as any).htfBias),
    newsDanger: danger ? `${danger.currency} ${danger.title} خلال 15 دقيقة` : null,
    poorData: (d as any).poorData ? `${(d as any).qualityNote} — ${(d as any).dataSource}` : null,
    minAgreement: opts.minAgreement ?? DEFAULT_MIN_AGREEMENT,
  };
  const tech = technicalVerdict(vin);
  const ai = aiConsensus(aiResults);
  // The platform's final technical decision (same function as the web page):
  // a calibrated evidence model when one is active for this timeframe.
  let decision: TechDecision | undefined;
  try {
    const cs: any[] = Array.isArray((d as any).candlesLong) ? (d as any).candlesLong : Array.isArray((d as any).candles) ? (d as any).candles : [];
    if (cs.length > 80) {
      const gaps = cs.slice(-20).map((c: any, i: number, a: any[]) => (i ? (c.time - a[i - 1].time) * 1000 : Infinity)).filter(isFinite).sort((a: number, b: number) => a - b);
      const barMs = gaps[Math.floor(gaps.length / 2)] || 60_000;
      const tfOf: Record<number, string> = { 60_000: "1m", 300_000: "5m", 900_000: "15m", 1_800_000: "30m", 3_600_000: "1h", 14_400_000: "4h", 86_400_000: "1d" };
      const tfMsOf: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
      const hard: string[] = [];
      if (vin.poorData) hard.push(`بيانات السوق غير صالحة (${vin.poorData})`);
      if (vin.newsDanger) hard.push(`خبر عالي التأثير: ${vin.newsDanger}`);
      const vol = (d.filters as any[]).find(f => f.id === "volatility_filter");
      if (vol && !vol.passed) hard.push("تقلب مفرط");
      const tfKnown = opts.tf && tfMsOf[opts.tf] ? opts.tf : tfOf[barMs] ?? "";
      decision = decide({
        pair, tf: tfKnown, barMs: tfMsOf[tfKnown] ?? barMs, htfDir: vin.htfDir ?? 0, verdict: tech, hardGates: hard, decimals: PAIRS[pair]?.decimals,
        bars: cs.map((c: any) => ({ t: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close })),
        binary: !!(d as any).binary,
      });
    }
  } catch (e: any) { console.warn("[decide] bot:", e?.message); }
  const calibrated = decision?.source === "calibrated";

  let dir: "BUY" | "SELL" | "HOLD";
  let conf: number;
  const reasons: string[] = [...tech.reasons];
  const blockers: string[] = [];

  if (ai.answered > 0) {
    // With AI: the answer most models agree on — but only as a CONFIRMATION of
    // the technical evidence, and inside the same factual gates.
    dir = ai.label === "SPLIT" ? "HOLD" : ai.label;
    conf = ai.avgConf;
    if (calibrated) {
      // Calibrated model decides; the AI may only confirm it or veto it.
      if (decision!.direction === "HOLD") dir = "HOLD";
      else if (dir !== decision!.direction) { reasons.push(`نماذج AI لم تؤكد قرار النموذج المُعايَر (${decision!.direction === "BUY" ? "شراء" : "بيع"}) — رفض`); dir = "HOLD"; }
      conf = decision!.value;
    }
    reasons.push(`أصوات AI: ${ai.buys} شراء · ${ai.sells} بيع · ${ai.holds} انتظار من ${ai.answered}`);
    reasons.push(ai.label === "SPLIT"
      ? "تعادل في الأصوات — لا توافق كافٍ"
      : `القرار الأكثر توافقاً: ${ai.label === "BUY" ? "شراء" : ai.label === "SELL" ? "بيع" : "انتظار"} (${ai.votes}/${ai.answered})`);
    if (calibrated) blockers.push(...decision!.blockers);   // hard gates only; the model already decided
    else if (dir !== "HOLD") blockers.push(...aiDecisionGates(tech, dir, vin));
    // Quorum: "the answer most models agree on" needs at least 2 models answering.
    if (ai.answered < MIN_AI_ANSWERS) {
      blockers.push(`استجاب ${ai.answered} من ${aiResults.length} نماذج AI فقط — القرار التوافقي يحتاج ${MIN_AI_ANSWERS} نماذج على الأقل (تحقق من مفاتيح/رصيد النماذج)`);
    }
  } else {
    // Technical only: the calibrated decision when active, else the verdict
    // itself (agreement ≥ threshold, ≥ 4 strategies, all gates).
    if (calibrated) { dir = decision!.direction; conf = decision!.value; blockers.push(...decision!.blockers); }
    else { dir = tech.direction; conf = tech.agreement; blockers.push(...tech.blockers); }
    if (aiResults.length > 0) blockers.push(`لم يستجب أي نموذج AI من ${aiResults.length} (تحقق من مفاتيح/رصيد النماذج)`);
  }

  let costPct = spreadCostPct(pair, d.ATR);
  const binary = (d as any).binary as { expiry: number; tfMin: number } | undefined;
  // Binary options pay a fixed amount at expiry: no stop, no spread → no cost gate.
  if (blockers.length) dir = "HOLD";

  // ── Levels: AI levels only if they are sane, otherwise ATR-based ──
  let entry = NaN, sl = NaN, tp = NaN, rr = NaN, levelsFrom: "AI" | "ATR" | "" = "";
  if (dir !== "HOLD") {
    const px = tradePrice(d); // live quote at the analysis moment (else last close)
    // A calibrated forex model fixes its own measured stop/target (in its ATR);
    // AI levels are not used then — they were not what was measured.
    const lv = calibrated && !binary ? decision!.levels : null;
    const atr = (lv?.atr ?? 0) > 0 ? lv!.atr! : d.ATR || px * 0.001;
    const isBuy = dir === "BUY";
    const candidates = lv ? [] : aiResults
      .filter((r: any) => r.signal === dir)
      .sort((a: any, b: any) => b.confidence - a.confidence);
    for (const r of candidates) {
      const e = firstNumber(r.entry), s0 = firstNumber(r.sl), t0 = firstNumber(r.tp);
      const e1 = isFinite(e) ? e : px;
      if (!isFinite(s0) || !isFinite(t0)) continue;
      const risk = isBuy ? e1 - s0 : s0 - e1, reward = isBuy ? t0 - e1 : e1 - t0;
      if (risk >= 0.5 * atr && reward / risk >= MIN_RR && Math.abs(e1 - px) <= atr) {
        entry = e1; sl = s0; tp = t0; rr = reward / risk; levelsFrom = "AI"; break;
      }
    }
    if (!levelsFrom) {
      const slM = lv?.slAtr ?? 1.5, tpM = lv?.tpAtr ?? 2.5;
      entry = px;
      sl = isBuy ? px - slM * atr : px + slM * atr;
      tp = isBuy ? px + tpM * atr : px - tpM * atr;
      rr = tpM / slM; levelsFrom = "ATR";
    }
    // Spread vs. the ACTUAL stop of this signal (realistic retail spread).
    if (!binary) {
      const sp = expectedSpread(pair);
      const stop = Math.abs(entry - sl);
      if (sp !== null && stop > 0) {
        costPct = (sp / stop) * 100;
        if (COST_BLOCK_PCT > 0 && costPct >= COST_BLOCK_PCT) {
          blockers.push(`السبريد المتوقع ≈ ${costPct.toFixed(0)}% من وقف الخسارة (الحد ${COST_BLOCK_PCT}%) — الصفقة تبدأ بخسارة كبيرة؛ استخدم إطاراً أعلى`);
          dir = "HOLD"; entry = NaN; sl = NaN; tp = NaN; rr = NaN; levelsFrom = "";
        }
      }
    }
  }
  // ── Binary expiry: fixed by the user, else median of the agreeing models,
  //    else from trend strength (strong trend → hold longer, range → shorter).
  let expiry: number | undefined, expiryFrom: Recommendation["expiryFrom"];
  if (binary && dir !== "HOLD") {
    const clampE = (n: number) => Math.max(2, Math.min(30, Math.round(n)));
    const votes = aiResults
      .filter((r: any) => r.signal === dir && Number.isFinite(r.expiryCandles) && r.expiryCandles >= 1)
      .map((r: any) => clampE(r.expiryCandles)).sort((a: number, b: number) => a - b);
    if (binary.expiry > 0) { expiry = binary.expiry; expiryFrom = "fixed"; }
    else if (votes.length) { expiry = votes[Math.floor((votes.length - 1) / 2)]; expiryFrom = "AI"; }
    else { const adx = d.ADX?.adx ?? 20; expiry = adx >= 30 ? 10 : adx >= 25 ? 7 : adx >= 20 ? 5 : 3; expiryFrom = "ADX"; }
  }
  // Manual forex analysis: the professional top-down report IS the final decision;
  // AI models (when asked) confirm it or veto it.
  const pro: ProReport | undefined = (d as any).proReport;
  if (pro && !binary) {
    const pl = pro.plan;
    let pdir: "BUY" | "SELL" | "HOLD" = pl.action === "WAIT" ? "HOLD" : pl.action;
    const pblock = [...pl.blockers];
    if (pdir !== "HOLD" && ai.answered > 0) {
      const agree = aiResults.filter((r: any) => r.signal === pdir).length;
      if (ai.answered < MIN_AI_ANSWERS) { pblock.push(`استجاب ${ai.answered} نموذج AI فقط — التأكيد يحتاج ${MIN_AI_ANSWERS}`); pdir = "HOLD"; }
      else if (agree * 2 < ai.answered) { pblock.push(`نماذج AI لم تؤكد الخطة (${agree}/${ai.answered} يؤيد)`); pdir = "HOLD"; }
    }
    const tpP = (pl.tps[1] ?? pl.tps[0])?.price;
    return {
      decision, pro, dir: pdir, conf: pl.confluence,
      entry: pl.entryFrom ?? tradePrice(d), sl: pl.sl ?? NaN, tp: tpP ?? NaN,
      rr: pl.sl !== null && tpP !== undefined && pl.entryFrom !== null ? Math.abs(tpP - pl.entryFrom) / Math.abs(pl.entryFrom - pl.sl) : NaN,
      levelsFrom: "PRO", reasons: [pro.summary], blockers: pdir === "HOLD" ? pblock : [], costPct, tech,
    };
  }
  return { decision, dir, conf, entry, sl, tp, rr, levelsFrom, reasons, blockers, costPct, expiry, expiryFrom, tech };
}

function buildRecommendation(
  pair: string,
  d: Awaited<ReturnType<typeof fetchMarket>>,
  aiResults: any[],
  news: NewsEvent[] = [],
): string[] {
  const rec = computeRecommendation(pair, d, aiResults, news);
  if (rec.pro) return [``, `<i>⬆️ القرار النهائي في أعلى الرسالة.</i>`];
  const dirLabel = rec.dir === "BUY" ? "🟢 <b>شراء</b>" : rec.dir === "SELL" ? "🔴 <b>بيع</b>" : "🟡 <b>انتظار</b>";
  const out = [
    ``,
    aiResults.some((r: any) => ["BUY", "SELL", "HOLD"].includes(r.signal))
      ? `<b>━━ ✅ القرار النهائي — الأكثر توافقاً بين نماذج AI ━━</b>`
      : `<b>━━ ✅ القرار النهائي — تحليل فني (بدون AI) ━━</b>`,
    // Technical path: rec.conf is the weighted evidence agreement, not a win rate;
    // AI path: the models' self-reported confidence. Name each for what it is.
    rec.decision?.source === "calibrated"
      ? `${dirLabel} | 🎯 ${rec.decision.valueLabel}`
      : rec.dir === "HOLD" ? dirLabel : `${dirLabel} | ${aiResults.some((r: any) => ["BUY", "SELL", "HOLD"].includes(r.signal)) ? "ثقة AI المعلنة" : "توافق الأدلة"} <code>${rec.conf}%</code> <i>(ليست نسبة فوز — لم يُعايَر بعد)</i>`,
    `📝 <i>${rec.reasons.join("، ")}.</i>`,
  ];
  if (rec.decision?.families.length) {
    out.push(`<b>🧪 الأدلة الخمس:</b>`);
    for (const f of rec.decision.families) out.push(`${f.lean > 0 ? "🟢" : f.lean < 0 ? "🔴" : "⚪"} <b>${f.name}:</b> ${f.text}`);
  }
  for (const b of rec.blockers) out.push(`⛔ ${b}`);
  const binary = (d as any).binary as { expiry: number; tfMin: number } | undefined;
  if (binary) {
    if (rec.dir !== "HOLD") out.push(...binaryLines(d, rec, binary.tfMin));
    else if (!rec.blockers.length) out.push(`⏸️ <i>لا صفقة واضحة الآن — انتظر تحسّن التوافق.</i>`);
    out.push(`⚠️ <i>إدارة المخاطرة: لا تخاطر بأكثر من 1–2% من الرصيد في الصفقة.</i>`);
    return out;
  }
  if (rec.costPct !== null) out.push(`💸 تكلفة السبريد ≈ <code>${rec.costPct.toFixed(0)}%</code> من وقف الخسارة${rec.costPct >= 12 ? " ⚠️" : ""}`);
  if (rec.dir !== "HOLD") {
    out.push(`🎯 دخول <code>${d.fmt(rec.entry)}</code> | 🛑 وقف <code>${d.fmt(rec.sl)}</code> | 🎯 هدف <code>${d.fmt(rec.tp)}</code>`);
    out.push(`⚖️ العائد:المخاطرة <code>1:${rec.rr.toFixed(2)}</code> — ${rec.levelsFrom === "AI" ? "مستويات AI بعد التحقق" : rec.decision?.source === "calibrated" ? `مستويات النموذج المُعايَر (${rec.decision.levelsLabel})` : "مستويات محسوبة من ATR — غير مُعايَرة (مستويات AI لم تجتز الفحص)"}`);
    if (rec.decision?.source === "calibrated" && rec.decision.levels.maxBars) out.push(`⌛ <i>القياس افترض إغلاق الصفقة بعد ${rec.decision.levels.maxBars} شمعة إن لم يُلمس الوقف أو الهدف.</i>`);
  } else if (!rec.blockers.length) {
    out.push(`⏸️ <i>لا صفقة واضحة الآن — انتظر تحسّن التوافق.</i>`);
  }
  out.push(`⚠️ <i>إدارة المخاطرة: لا تخاطر بأكثر من 1–2% من رأس المال.</i>`);
  return out;
}

/** Clock time in the owner's zone (HAYO_TZ, default Asia/Damascus) as "23:13:07 (UTC+3)". */
const OWNER_TZ = process.env.HAYO_TZ || "Asia/Damascus";
function localAndUtc(ms: number): string {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: OWNER_TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZoneName: "shortOffset" }).formatToParts(new Date(ms));
    const get = (t: string) => parts.find(x => x.type === t)?.value ?? "";
    const off = get("timeZoneName").replace("GMT", "UTC");
    return `${get("hour")}:${get("minute")}:${get("second")} (${off === "UTC" ? "UTC+0" : off})`;
  } catch {
    return `${new Date(ms).toISOString().slice(11, 19)} (UTC)`;
  }
}

// ─── Compact signal messages ──────────────────────────────────────────
// Automatic signals are sent SHORT (what to do, at what price, how strong);
// the full analysis + chart stay one tap away behind "📋 التحليل الكامل".
interface CompactSignal {
  title: string; pair: string; tf: string; dir: "BUY" | "SELL";
  entry: number; fmt: (n: number) => string; strengthPct?: number; strengthNote?: string; at: number;
  binary?: { candles: number; tfMin: number };
  forex?: { sl: number };
  /** a pending stop order (enter only after a break): shown as such, never sent to the market-execution EA */
  pending?: boolean;
}
function compactSignalText(o: CompactSignal): string {
  const p = PAIRS[o.pair];
  const lines = [
    `<b>${o.title}</b>`,
    `${p.flag} <b>${p.label}</b> | <code>${o.tf}</code>`,
    o.binary ? (o.dir === "BUY" ? `🟢 <b>شراء — CALL</b>` : `🔴 <b>بيع — PUT</b>`)
      : o.pending ? (o.dir === "BUY" ? `🟢 <b>شراء معلّق (Buy Stop)</b>` : `🔴 <b>بيع معلّق (Sell Stop)</b>`)
      : (o.dir === "BUY" ? `🟢 <b>شراء</b>` : `🔴 <b>بيع</b>`),
    o.pending ? `💵 الدخول فقط عند <code>${o.fmt(o.entry)}</code> بعد إغلاق شمعة خلف المستوى` : `💵 الدخول: <code>${o.fmt(o.entry)}</code>`,
  ];
  if (o.binary) {
    lines.push(`⌛ المدة: <b>${o.binary.candles} شموع</b> (${o.binary.candles * o.binary.tfMin} دقيقة)`);
  } else if (o.forex && isFinite(o.forex.sl)) {
    const r = Math.abs(o.entry - o.forex.sl), s = o.dir === "BUY" ? 1 : -1;
    lines.push(`🛑 وقف الخسارة: <code>${o.fmt(o.forex.sl)}</code>`);
    TP_R.forEach((m, i) => lines.push(`🎯 الهدف ${i + 1}: <code>${o.fmt(o.entry + s * m * r)}</code>`));
  }
  if (Number.isFinite(o.strengthPct)) lines.push(`💪 قوة الإشارة: <b>${o.strengthPct}%</b>${o.strengthNote ? ` <i>${o.strengthNote}</i>` : ""}`);
  lines.push(`⏱ ${localAndUtc(o.at)}`);
  return lines.join("\n");
}
const detailStore = new Map<string, { text: string; chart: Buffer | null; caption: string }>();
let detailSeq = 0;
function storeDetails(text: string, chart: Buffer | null, caption: string): string {
  const id = `${Date.now().toString(36)}${(++detailSeq).toString(36)}`;
  detailStore.set(id, { text, chart, caption });
  while (detailStore.size > 40) detailStore.delete(detailStore.keys().next().value as string);
  return id;
}
/** Send the short signal with a button that reveals the full analysis. */
async function sendCompactSignal(bot: TelegramBot, chatId: number, o: CompactSignal, fullText: string, chart: Buffer | null, caption: string): Promise<void> {
  const id = storeDetails(fullText, chart, caption);
  await sendHtmlSafe(bot, chatId, compactSignalText(o), {
    reply_markup: { inline_keyboard: [[
      { text: "📋 التحليل الكامل", callback_data: `full:${id}` },
      { text: "🔄 إعادة تحليل", callback_data: `pair:${o.pair}` },
    ]] },
  });
  // Forex signals (entry + SL) are also queued for the MT4 bridge EA (/ea).
  if (o.forex && !o.binary && !o.pending && isFinite(o.forex.sl)) {
    enqueueEaSignal({ pair: o.pair, dir: o.dir, entry: o.entry, sl: o.forex.sl, source: `${o.title} ${o.tf}` })
      .catch(err => console.warn("[EA] enqueue failed:", err?.message));
  }
  // EVERY signal (binary / convergence / trap / forex) is also queued as a
  // draw-only "mark" so the MT4 indicator can plot an arrow on the current
  // candle the moment it appears. This never places a trade.
  try { enqueueEaMark({ pair: o.pair, dir: o.dir, price: o.entry, kind: o.binary ? "binary" : "forex", candles: o.binary?.candles ?? 0 }); }
  catch (err: any) { console.warn("[EA] mark failed:", err?.message); }
}

/**
 * ONE auto signal from the professional report, for BOTH trading styles, short
 * and direct. Each style has its own eligibility:
 *   • binary  — an immediate entry only (no strong level / trendline right ahead,
 *               i.e. not a pending plan); the spread does not apply;
 *   • forex   — the full plan (market or pending stop order), spread included.
 * Both need the grade in HAYO_AUTO_PRO_GRADES (default A only — "strong"). With AI on, a
 * majority of the answering models must confirm the side. Returns what was sent.
 */
async function sendProAutoSignal(bot: TelegramBot, chatId: number, o: {
  pair: string; tf: string; d: any; news: NewsEvent[]; useAI: boolean; label: string;
  summary: { lines: string[]; sent: number };
}): Promise<{ binary: boolean; forex: boolean; expiryMin: number }> {
  const { pair, tf, d, news, label, summary } = o;
  const none = { binary: false, forex: false, expiryMin: 0 };
  await attachProReport(pair, tf, d, news);
  const pr: ProReport | undefined = d.proReport;
  if (!pr) { summary.lines.push(`⚠️ ${label}: تعذّر بناء التقرير الفني`); return none; }
  const pl = pr.plan, side = pl.side;
  const grades = (process.env.HAYO_AUTO_PRO_GRADES ?? "A").split(",").map(x => x.trim());
  const onlySpread = pl.blockers.length > 0 && pl.blockers.every(b => b.startsWith("السبريد"));
  // HIGH-ACCURACY mode (default ON): only aligned strong-trend continuation setups —
  // the lab showed this is the one regime with a measured directional edge. Set
  // HAYO_AUTO_HIGH_ACCURACY=0 to also allow ordinary grade-A/B signals.
  const hiAccMode = (process.env.HAYO_AUTO_HIGH_ACCURACY ?? "1") !== "0";
  const gradeOk = grades.includes(pl.grade) && (!hiAccMode || pl.highAccuracy);
  if (hiAccMode && !pl.highAccuracy && pl.side && pl.action !== "WAIT") {
    summary.lines.push(`🎯 ${label}: ليست إشارة دقة عالية (${pl.setup === "reversal" ? "عكس الاتجاه الأعلى" : pl.setup === "range" ? "سوق عرضي" : `تقييم ${pl.grade}`}) — لا تُرسَل`);
    return none;
  }
  let forexOk = !!side && pl.action !== "WAIT" && gradeOk;
  // binary needs an entry NOW: not a stop beyond a level (pending), not a wait for a pullback
  const immediate = pl.entryType === "market" || pl.entryType === "range";
  let binaryOk = !!side && immediate && gradeOk && (pl.action !== "WAIT" || onlySpread);
  const binWhy = !side ? "لا تحيّز واضح" : pl.pending ? "مستوى قوي أمام السعر — لا دخول فوري"
    : pl.entryType === "pullback" ? `السعر ممتد — انتظر ارتداداً إلى ${pl.entryFrom !== null ? d.fmt(pl.entryFrom) : "المتوسط"}` : !gradeOk ? `تقييم ${pl.grade}` : (pl.blockers.find(b => !b.startsWith("السبريد")) ?? "");
  const fxWhy = !side ? "لا تحيّز واضح" : !gradeOk ? `تقييم ${pl.grade}` : (pl.blockers[0] ?? "");
  // Claude Edge gate: no signal from a cell that LOST money in the lab (default),
  // or only from proven cells ("proven-only"); "off" disables the gate.
  await refreshEdge();
  const cell = edgeCell(pair, tf, pl.grade), gate = await edgeGateMode();
  let edgeWhy = "";
  if (forexOk && !edgeAllows(cell, gate, "forex")) { forexOk = false; edgeWhy = "Claude Edge: هذه الخلية خاسرة تاريخياً"; }
  if (binaryOk && !edgeAllows(cell, gate, "binary")) { binaryOk = false; edgeWhy = "Claude Edge: هذه الخلية خاسرة تاريخياً"; }
  if (!forexOk && !binaryOk && edgeWhy) { summary.lines.push(`🧪 ${label}: ${edgeWhy} (تقييم ${pl.grade})`); return none; }
  if (!forexOk && !binaryOk) {
    summary.lines.push(`➖ ${label}: ${escHtml(pl.blockers[0] ?? (pl.grade === "—" ? (pl.cons[0] ?? "لا تلاقٍ كافٍ") : `تقييم ${pl.grade}${pl.pending ? " (أمر معلّق)" : ""} أقل من المطلوب`))}`);
    return none;
  }
  // AI (optional): confirm or veto the side
  let aiLine = "";
  if (o.useAI) {
    const chart = await renderPairChart(pair, tf, d).catch(() => null);
    const htfBias = await computeHtfBias(pair, tf).catch(() => "");
    const ai = (await runAI(pair, tf, d, news, chart, htfBias)).filter((r: any) => ["BUY", "SELL", "HOLD"].includes(r.signal));
    const agree = ai.filter((r: any) => r.signal === side).length;
    if (ai.length >= MIN_AI_ANSWERS && agree * 2 < ai.length) {
      summary.lines.push(`🤖 ${label}: AI لم يؤكد (${agree}/${ai.length})`);
      return none;
    }
    aiLine = ai.length ? `🤖 AI: ${agree}/${ai.length} يؤكد` : "🤖 AI: لا نموذج متاح — قرار فني";
  }
  const f = (v: number) => d.fmt(v), isBuy = side === "BUY";
  const tfMin = TF_MINUTES[tf] ?? 1, adx = d.ADX?.adx ?? 20;
  const n = autoConfig.binaryExpiry > 0 ? autoConfig.binaryExpiry : adx >= 30 ? 10 : adx >= 25 ? 7 : adx >= 20 ? 5 : 3;
  const tfs = pr.timeframes.map(t => `${t.tf} ${t.trend === 1 ? "📈" : t.trend === -1 ? "📉" : "↔️"}`).join(" · ");
  // the exit rule Claude Edge measured best for this cell (the plan's TP2 by default)
  const exitRule = cell?.exit ?? "tp2";
  const fxEntry = pl.entryFrom ?? tradePrice(d);
  let fxSl = pl.sl, fxTps = pl.tps.map(t => t.price);
  if (exitRule === "tp1" && fxTps.length) fxTps = [fxTps[0]];
  else if (exitRule === "atr" && pr.atr > 0) { const a = 1.5 * pr.atr, k = isBuy ? 1 : -1; fxSl = fxEntry - k * a; fxTps = [fxEntry + k * a]; }
  const fxLine = forexOk && fxSl !== null
    ? `💱 <b>فوركس:</b> ${pl.pending ? `${isBuy ? "Buy Stop" : "Sell Stop"} عند <code>${f(pl.entryFrom!)}</code> بعد إغلاق خلف المستوى`
        : pl.entryType === "pullback" ? `${isBuy ? "Buy Limit" : "Sell Limit"} عند الارتداد إلى <code>${f(pl.entryFrom!)}</code>`
        : `دخول الآن <code>${f(pl.entryFrom!)}</code>`} | وقف <code>${f(fxSl!)}</code> | ${fxTps.length > 1 ? "أهداف" : "الهدف"} ${fxTps.map(t => `<code>${f(t)}</code>`).join(" / ")}${exitRule !== "tp2" ? ` <i>(خروج ${exitRule === "tp1" ? "عند الهدف الأول" : "1.5 ATR"} — الأفضل تاريخياً)</i>` : ""}`
    : `💱 فوركس: لا — ${escHtml(fxWhy || "غير مؤهلة")}`;
  const binLine = binaryOk
    ? `🎰 <b>ثنائي:</b> ${isBuy ? "CALL" : "PUT"} الآن — <b>${n} ${n === 1 ? "شمعة" : "شموع"}</b> (${n * tfMin} د)`
    : `🎰 ثنائي: لا — ${escHtml(binWhy || "غير مؤهلة")}`;
  const text = [
    `📊 <b>إشارة فنية${pl.highAccuracy ? " 🎯 دقة عالية" : ""} — ${PAIRS[pair].label} ${tf}</b> | تقييم <b>${pl.grade}</b> · تلاقي ${pl.confluence}%`,
    pl.highAccuracy ? `<i>إعداد استمرار اتجاه قوي على الأطر الأعلى — الوضع الوحيد الذي أظهر أفضلية في المختبر</i>` : "",
    isBuy ? `🟢 <b>شراء</b>` : `🔴 <b>بيع</b>`,
    binLine,
    fxLine,
    `🧭 ${tfs} — ${escHtml(pr.structure.event)}`,
    `✅ ${pl.pros.slice(0, 3).map(escHtml).join(" • ")}`,
    ...(pl.cons.length ? [`⚠️ ${pl.cons.slice(0, 2).map(escHtml).join(" • ")}`] : []),
    ...(aiLine ? [aiLine] : []),
    ...(forexOk ? [edgeLine(cell, "forex")] : []),
    ...(binaryOk ? [edgeLine(cell, "binary")] : []),
  ].join("\n");
  const full = buildQuickMsg(pair, tf, d, news, await journalStatsLine("pro"), `🔔 <b>إشارة تلقائية — التحليل الكامل</b>`);
  const id = storeDetails(full, null, `${PAIRS[pair].label} ${tf}`);
  await sendHtmlSafe(bot, chatId, text, { reply_markup: { inline_keyboard: [[
    { text: "📋 التحليل الكامل", callback_data: `full:${id}` }, { text: "🔄 إعادة تحليل", callback_data: `pair:${pair}` },
  ]] } });
  // journal (separate live stats for each style) + MT4 bridge for immediate forex entries only
  const px = tradePrice(d);
  if (binaryOk) {
    const rb: Recommendation = { dir: side!, conf: pl.confluence, entry: px, sl: NaN, tp: NaN, rr: NaN, levelsFrom: "", reasons: [pr.summary], blockers: [], costPct: null, expiry: n, expiryFrom: "fixed" };
    await journalRecommendation(pair, TIMEFRAMES[tf].interval, rb, "tg-pro-bin", undefined, `engine:pro:v1;grade:${pl.grade};conf:${pl.confluence}`);
  }
  if (forexOk && fxSl !== null) {
    const tp = exitRule === "tp2" ? ((pl.tps[1] ?? pl.tps[0])?.price ?? NaN) : (fxTps[0] ?? NaN);
    const rf: Recommendation = { pro: pr, dir: side!, conf: pl.confluence, entry: pl.entryFrom ?? px, sl: fxSl, tp, rr: NaN, levelsFrom: "PRO", reasons: [pr.summary], blockers: [], costPct: null };
    await journalRecommendation(pair, TIMEFRAMES[tf].interval, rf, o.useAI ? "tg-pro-auto-ai" : "tg-pro-auto");
    if (immediate) enqueueEaSignal({ pair, dir: side!, entry: rf.entry, sl: fxSl, source: `PRO ${pl.grade} ${tf}` }).catch(err => console.warn("[EA] enqueue failed:", err?.message));
  }
  try { enqueueEaMark({ pair, dir: side!, price: px, kind: binaryOk ? "binary" : "forex", candles: binaryOk ? n : 0 }); } catch { /* draw-only */ }
  summary.sent++;
  summary.lines.push(`🚨 ${label}: ${isBuy ? "شراء" : "بيع"} تقييم ${pl.grade} — ${[binaryOk && "ثنائي", forexOk && (pl.pending ? "فوركس معلّق" : "فوركس")].filter(Boolean).join(" + ")}`);
  console.log(`[AutoScan] 🚨 PRO ${pair} ${tf} ${side} grade ${pl.grade} binary=${binaryOk} forex=${forexOk}${pl.pending ? " (pending)" : ""}`);
  return { binary: binaryOk, forex: forexOk, expiryMin: n * tfMin };
}

/** MT4 bridge status / controls (Telegram /ea). */
async function eaPanel(): Promise<{ text: string; kb: TelegramBot.InlineKeyboardMarkup }> {
  const s = await getEaSettings();
  const base = (process.env.APP_URL || "").replace(/\/$/, "") || "https://<your-app>.up.railway.app";
  const seen = s.lastSeen
    ? `🔌 آخر اتصال: ${Math.round((Date.now() - s.lastSeen.at) / 1000)} ث — حساب <code>${escHtml(s.lastSeen.acct)}</code> ${s.lastSeen.demo ? "(تجريبي)" : "(<b>حقيقي</b>)"}، رصيد <code>${escHtml(s.lastSeen.bal)}</code>`
    : "🔌 لم يتصل أي EA بعد";
  const text = [
    `<b>🤖 جسر MT4 — التنفيذ التلقائي لإشارات الفوركس</b>`,
    `الحالة: ${s.enabled ? "✅ <b>مفعّل</b> — كل إشارة فوركس تُرسل إلى MT4" : "⏸️ <b>متوقف</b> — لا تُرسل إشارات إلى MT4"}`,
    seen,
    ``,
    `<b>إعداد الـ EA في MT4:</b>`,
    `ServerURL: <code>${escHtml(base)}</code>`,
    `Token: <code>${s.token}</code>`,
    `<i>وأضف الرابط في MT4: Tools ← Options ← Expert Advisors ← Allow WebRequest for listed URL</i>`,
    ``,
    `<i>⚠️ المفتاح يعطي حق تنفيذ صفقات على حسابك — لا تشاركه. زر "مفتاح جديد" يلغي القديم.</i>`,
  ].join("\n");
  const kb: TelegramBot.InlineKeyboardMarkup = { inline_keyboard: [
    [s.enabled ? { text: "⏸️ إيقاف التنفيذ", callback_data: "ea:off" } : { text: "✅ تفعيل التنفيذ", callback_data: "ea:on" },
     { text: "🔄 تحديث", callback_data: "ea:show" }],
    [{ text: "🔑 مفتاح جديد", callback_data: "ea:token" }],
  ] };
  return { text, kb };
}

/** Deriv auto-execution status / controls (Telegram /deriv). */
async function derivPanel(): Promise<{ text: string; kb: TelegramBot.InlineKeyboardMarkup }> {
  const s = await getDerivSettings();
  let acctLine = "🔑 لا يوجد توكن — أرسل: <code>/deriv التوكن</code>";
  if (s.tokenEnc) {
    try {
      const a = await derivAccount();
      acctLine = `👤 الحساب <code>${escHtml(a.loginid)}</code> ${a.isVirtual ? "(تجريبي ✅)" : s.allowReal ? "(<b>حقيقي</b> — مسموح)" : "(<b>حقيقي</b> — التنفيذ عليه معطّل)"}${Number.isFinite(a.balance) ? ` — الرصيد <code>${a.balance.toFixed(2)} ${escHtml(a.currency)}</code>` : ""} ✅ متصل`;
    } catch (e: any) { acctLine = `⚠️ تعذر الاتصال بـ Deriv: ${escHtml(String(e?.message || e))}`; }
  }
  const st = s.stats;
  const text = [
    `<b>🎰 Deriv — تنفيذ تلقائي للخيارات الثنائية (Rise/Fall)</b>`,
    `الحالة: ${s.enabled ? "✅ <b>مفعّل</b>" : "⏸️ <b>متوقف</b>"}`,
    acctLine,
    `🆔 App ID: ${s.appId ? `<code>${escHtml(s.appId)}</code>` : "<i>غير محدد — مطلوب لتوكنات pat_ (أرسل /deriv appid الرقم)</i>"}`,
    `💵 مبلغ الصفقة: <b>${s.stake}</b>`,
    `📡 المصدر: ${s.source === "convergence" ? "<b>نظام التطابق فقط</b>" : "<b>كل إشارات الخيارات الثنائية</b> (التطابق + التلقائية)"}`,
    `📊 السجل: ${st.win} ربح / ${st.loss} خسارة${st.n ? ` (${Math.round(st.win / st.n * 100)}%)` : ""} — الصافي <b>${st.pnl >= 0 ? "+" : ""}${st.pnl.toFixed(2)}</b>`,
    ``,
    `<i>كل إشارة تُنفذ فوراً لحظة إرسالها بنفس الاتجاه ومدة الإشارة (عدد الشموع × الفريم).</i>`,
    `<i>الأوامر: /deriv التوكن · /deriv appid الرقم · /deriv stake 10 · /deriv real on|off</i>`,
  ].join("\n");
  const kb: TelegramBot.InlineKeyboardMarkup = { inline_keyboard: [
    [s.enabled ? { text: "⏸️ إيقاف التنفيذ", callback_data: "dv:off" } : { text: "✅ تفعيل التنفيذ", callback_data: "dv:on" },
     { text: "🔄 تحديث", callback_data: "dv:show" }],
    [{ text: s.source === "convergence" ? "📡 المصدر: التطابق فقط ↔️" : "📡 المصدر: الكل ↔️", callback_data: "dv:src" }],
    [1, 5, 10, 25].map(v => ({ text: `${s.stake === v ? "• " : ""}${v}`, callback_data: `dv:stake:${v}` })),
    [{ text: "🗑️ حذف التوكن", callback_data: "dv:deltoken" }],
  ] };
  return { text, kb };
}

/** Binary-options execution block: direction, entry price/time, expiry, win condition. */
function binaryLines(d: any, rec: Recommendation, tfMin: number): string[] {
  const dir = rec.dir, entry = rec.entry, n = rec.expiry ?? 5;
  const at = typeof d.liveAt === "number" ? d.liveAt : Date.now();
  const mins = n * tfMin;
  const from = rec.expiryFrom === "AI" ? "حدّدها AI (وسيط النماذج الموافِقة)" : rec.expiryFrom === "ADX" ? "من قوة الاتجاه ADX" : rec.expiryFrom === "model" ? "أفق نموذج الأوزان الذي اختُبر عليه" : "مدة ثابتة من الإعدادات";
  const breakEven = Math.round(100 / (1 + BINARY_PAYOUT));
  return [
    `<b>━━ 🎰 خيار ثنائي ━━</b>`,
    dir === "BUY" ? `🟢 <b>CALL — صعود</b>` : `🔴 <b>PUT — هبوط</b>`,
    `💵 سعر الدخول <code>${d.fmt(entry)}</code> ⏱ <i>${localAndUtc(at)}</i>`,
    `⌛ المدة: <b>${n} شموع</b> = ${mins} دقيقة → تنتهي ≈ <i>${localAndUtc(at + mins * 60_000)}</i>`,
    `<i>(${from})</i>`,
    `✅ تربح إذا كان السعر عند الانتهاء ${dir === "BUY" ? "أعلى" : "أدنى"} من <code>${d.fmt(entry)}</code>`,
    `📊 <i>نقطة التعادل: فوز ≥ ${breakEven}% من الصفقات (بعائد ${Math.round(BINARY_PAYOUT * 100)}%)</i>`,
  ];
}

// ─── Live signal journal (auto) ───────────────────────────────────────
// Every BUY/SELL recommendation the bot sends is logged and later graded
// (win/loss/expired) from real prices by the journal evaluator in router.ts,
// so the bot's REAL live hit-rate is measured without selection bias.
let ownerUserIdCache: number | null | undefined;
async function ownerUserId(): Promise<number | null> {
  if (ownerUserIdCache !== undefined) return ownerUserIdCache;
  try {
    const { db } = await import("@workspace/db");
    const { users } = await import("@workspace/db/schema");
    const { eq, asc } = await import("drizzle-orm");
    const [u] = await db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).orderBy(asc(users.id)).limit(1);
    const id = u?.id ?? null;
    ownerUserIdCache = id;
    return id;
  } catch {
    ownerUserIdCache = null;
    return null;
  }
}

const journalDedup = new Map<string, number>();
async function journalRecommendation(pair: string, interval: string, rec: Recommendation, source: string, convergenceProfile?: string, extraNote?: string): Promise<number | null> {
  // Professional-report decisions get their own sources (separate live stats)
  // and carry the pending-order fields the evaluator needs.
  if (rec.pro && rec.levelsFrom === "PRO") {
    source = source.startsWith("tg-pro") ? source : source === "tg-manual" ? "tg-pro-ai" : source === "tg-manual-tech" ? "tg-pro" : source;
    const pl = rec.pro.plan;
    extraNote = `engine:pro:v1;grade:${pl.grade};conf:${pl.confluence}${pl.pending ? ";pending:1;fillbars:12" : pl.entryType === "pullback" ? ";pending:limit;fillbars:12" : ""}`;
  }
  const isBinary = source === "tg-pro-bin" || source === "tg-bin" || source === "tg-wgt" || source === "tg-trap" || source === "tg-box" || source === "tg-tmasr" || source === "tg-fusion" || source === "tg-tech" || source === "tg-conv-bin" || source === "tg-conv-shadow";
  if (rec.dir === "HOLD" || !isFinite(rec.entry) || (!isBinary && !isFinite(rec.sl))) return null;
  const key = `${pair}|${interval}|${rec.dir}|${source}`;
  const dedupMs = isBinary ? 60 * 1000 : 30 * 60 * 1000;
  if (Date.now() - (journalDedup.get(key) ?? 0) < dedupMs) return null; // same setup re-sent
  journalDedup.set(key, Date.now());
  try {
    const { insertSignalJournal, ensureSignalJournalSchema } = await import("../hayo/db.js");
    await ensureSignalJournalSchema();
    const journalId = await insertSignalJournal({
      userId: await ownerUserId(), pair, timeframe: interval, direction: rec.dir,
      entry: rec.entry, stopLoss: isBinary ? rec.entry : rec.sl, takeProfit: isBinary ? null : rec.tp, confidence: rec.conf, source,
      note: extraNote && source.startsWith("tg-pro") && !isBinary ? extraNote : extraNote ? `${extraNote};binary:${rec.expiry ?? 5}` : source === "tg-conv-bin" || source === "tg-conv-shadow"
        ? `binary:${rec.expiry ?? 5};convergence:${convergenceProfile ?? `${convergenceConfig.preset}-${convergenceConfig.useAI ? "ai" : "tech"}:v1:${rec.expiry ?? 5}`}`
        : isBinary ? `binary:${rec.expiry ?? 5}` : rec.levelsFrom === "AI" ? "levels: AI (validated)" : "levels: ATR",
    });
    return journalId || null;
  } catch (err: any) { console.error("[Journal] insert failed:", err.message); return null; }
}

/** One-line live track record of the bot's own recommendations. */
async function journalStatsLine(kind: boolean | "binary" | "weights" | "trap" | "forex" | "pro" = "forex"): Promise<string> {
  const k = kind === true ? "binary" : kind === false ? "forex" : kind;
  try {
    const { getJournalStats } = await import("../hayo/db.js");
    const st = await getJournalStats(await ownerUserId(), k);
    if (!st) return "";
    if (k === "pro") {
      const closed = Number(st.wins ?? 0) + Number(st.losses ?? 0);
      if (closed === 0) return `📒 <i>سجل النظام الاحترافي (حي، منذ التطوير): لا صفقات مغلقة بعد (${st.open ?? 0} قيد المتابعة — الأوامر المعلّقة تُحسب فقط إذا وصل السعر للدخول)</i>`;
      return `📒 <b>سجل النظام الاحترافي (حي):</b> ${closed} مغلقة | فوز <code>${st.winRate}%</code> | متوسط <code>${Number(st.avgR ?? 0) >= 0 ? "+" : ""}${Number(st.avgR ?? 0).toFixed(2)}R</code> | معامل ربح <code>${st.profitFactor}</code>${closed < 30 ? " <i>(عينة صغيرة)</i>" : ""}`;
    }
    if (k !== "forex") {
      const title = k === "weights" ? "⚖️ سجل نظام الأوزان (حي)" : k === "trap" ? "🪤 سجل فخ السيولة (حي)" : "🎰 سجل الإشارات الثنائية التلقائية";
      const n = Number(st.wins ?? 0) + Number(st.losses ?? 0);
      if (n === 0) return `<i>${title}: لا صفقات منتهية بعد (${st.open ?? 0} قيد الانتظار)</i>`;
      const be = Math.round(100 / (1 + BINARY_PAYOUT));
      return `<b>${title}:</b> ${n} صفقة | فوز <code>${st.winRate}%</code> (التعادل ${be}%) | صافي <code>${Number(st.totalR) >= 0 ? "+" : ""}${Number(st.totalR).toFixed(2)}</code> رهان${n < 30 ? " <i>(عينة صغيرة)</i>" : ""}`;
    }
    const closed = Number(st.wins ?? 0) + Number(st.losses ?? 0);
    if (closed === 0) return `📒 <i>سجل الإشارات الحي: لا صفقات مغلقة بعد (${st.open ?? 0} مفتوحة)</i>`;
    return `📒 <b>سجل الإشارات الحي:</b> ${closed} مغلقة | فوز <code>${st.winRate ?? Math.round(Number(st.wins) / closed * 100)}%</code> | متوسط <code>${Number(st.avgR ?? 0) >= 0 ? "+" : ""}${Number(st.avgR ?? 0).toFixed(2)}R</code>${closed < 30 ? " <i>(عينة صغيرة)</i>" : ""}`;
  } catch { return ""; }
}

function buildAIMsg(
  pair: string, tf: string,
  d: Awaited<ReturnType<typeof fetchMarket>>,
  aiResults: any[],
  isAutoSignal = false,
  news: NewsEvent[] = [],
  htfBias = "",
  journalLine = "",
) {
  const p = PAIRS[pair];
  const buys  = d.strategies.filter(s=>s.signal==="BUY").length;
  const sells = d.strategies.filter(s=>s.signal==="SELL").length;
  const ai = aiConsensus(aiResults);
  const aiCons = ai.label==="BUY"?"🟢 شراء":ai.label==="SELL"?"🔴 بيع":ai.label==="HOLD"?"🟡 انتظار":"⚖️ منقسم";
  const avgConf = ai.avgConf;
  const highImpactNews = news.filter(e=>e.impact==="High");
  // Live news countdown: nearest high-impact event + a danger/caution gate.
  const fmtCd = (m: number|null) => {
    if (m === null) return "";
    const a = Math.abs(m), h = Math.floor(a/60), mm = a%60, dur = h>0?`${h}س${mm}د`:`${mm}د`;
    return m >= 0 ? ` ⏳بعد ${dur}` : ` ✅منذ ${dur}`;
  };
  const nextHigh = highImpactNews.filter(e=>e.minutesUntil!==null).sort((a,b)=>Math.abs(a.minutesUntil!)-Math.abs(b.minutesUntil!))[0];
  const newsGate = nextHigh
    ? (Math.abs(nextHigh.minutesUntil!) <= 15
        ? `🚫 <b>منطقة خطر</b>: ${nextHigh.currency} ${nextHigh.title}${fmtCd(nextHigh.minutesUntil)} — تجنّب الدخول`
        : Math.abs(nextHigh.minutesUntil!) <= 60
        ? `⚠️ <b>حذر</b>: ${nextHigh.currency} ${nextHigh.title}${fmtCd(nextHigh.minutesUntil)} — قلّل المخاطرة`
        : `🟢 أقرب خبر عالي التأثير: ${nextHigh.currency} ${nextHigh.title}${fmtCd(nextHigh.minutesUntil)}`)
    : "";

  const hasPro = !!(d as any).proReport && !(d as any).binary;
  return [
    isAutoSignal ? `🔔 <b>إشارة تلقائية!</b>` : "",
    `${p.flag} <b>تحليل AI كامل — ${p.label}</b> | <code>${tf}</code>`,
    priceLine(d),
    dataLine(d),
    ...proTopLines(pair, d, aiResults, news),
    // With the professional report the message carries ONE result: no second
    // decision from the 16 strategies / filters below.
    ...(hasPro ? [] : [
    ``,
    `<b>━━ 📊 المؤشرات ━━</b>`,
    `RSI <code>${d.RSI.toFixed(1)}</code> ${d.RSI<30?"🔴 ذروة بيع":d.RSI>70?"🟢 ذروة شراء":"⚪"} | MACD ${d.MACD.macd>d.MACD.signal?"✅ صاعد":"❌ هابط"}`,
    `SMA20 ${d.price>d.SMA20?"✅":"❌"} | SMA50 ${d.price>d.SMA50?"✅":"❌"}${d.SMA200?" | SMA200 "+(d.price>d.SMA200?"✅":"❌"):""}`,
    `BB ${d.price<d.BB.lower?"↓ أسفل النطاق":d.price>d.BB.upper?"↑ أعلى النطاق":"↔ داخل النطاق"} | ATR <code>${d.fmt(d.ATR)}</code>`,
    ``,
    `<b>━━ 🎯 الاستراتيجيات (${buys}🟢 ${sells}🔴 ${d.strategies.length-buys-sells}🟡) ━━</b>`,
    ...d.strategies.map(s=>`${s.emoji} ${s.name}: ${sigIcon(s.signal)}${s.signal!=="NEUTRAL"?` <code>${s.strength}%</code>`:""}`),
    ``,
    `<b>━━ 🔍 الفلاتر ━━</b>`,
    ...d.filters.map(f=>`${f.passed?"✅":"⚠️"} ${f.emoji} ${f.name}: <i>${escHtml(f.desc.split("—")[0].trim())}</i>`),
    ...(htfBias ? [``, `<b>━━ 🧭 الإطار الأعلى (MTF) ━━</b>`, `🧭 ${htfBias}`] : []),
    // News — live countdown + gate
    ...(highImpactNews.length>0 ? [
      ``,
      `<b>━━ 📰 أخبار عالية التأثير (حي) ━━</b>`,
      ...highImpactNews.map(e=>`🔴 ${e.currency} — ${e.title}${fmtCd(e.minutesUntil)}`),
      newsGate ? `🕒 ${newsGate}` : "",
    ] : news.length>0 ? [
      ``,
      `📰 أخبار متوسطة: ${news.map(e=>e.currency+"—"+e.title.slice(0,22)+fmtCd(e.minutesUntil)).join(" | ")}`,
    ] : []),
    ]),
    ``,
    `<b>━━ 🤖 الذكاء الاصطناعي (${aiResults.length} نماذج — ${aiResults.filter((r:any)=>r.sawChart).length} قرأت الشارت 👁️) ━━</b>`,
    ...aiResults.map((r:any)=>r.signal==="ERROR"
      ? `${r.icon} <b>${r.name}</b>: ⚠️ غير متاح`
      : [
          `${r.icon} <b>${r.name}</b>${r.sawChart?" 👁️":""}: ${r.signal==="BUY"?"🟢 شراء":r.signal==="SELL"?"🔴 بيع":"🟡 انتظار"} <code>${r.confidence}%</code> | خطر: ${r.risk==="LOW"?"🟢 منخفض":r.risk==="HIGH"?"🔴 مرتفع":"🟡 متوسط"}`,
          ...(r.sawChart && r.chartReading ? [`   👁️ ${r.chartAgrees===false?"⚠️ الشارت يناقض المؤشرات":r.chartAgrees===true?"✅ الشارت يؤكد المؤشرات":"الشارت"}: <i>${escHtml(r.chartReading.slice(0,160))}${r.chartReading.length>160?"…":""}</i>`] : []),
          `   💬 <i>${escHtml(r.reasoning.slice(0,120))}${r.reasoning.length>120?"…":""}</i>`,
          `   🎯 دخول <code>${escHtml(r.entry)}</code> | SL <code>${escHtml(r.sl)}</code> | TP <code>${escHtml(r.tp)}</code>`,
        ].join("\n")
    ),
    ...(hasPro ? [] : [
    ``,
    `┌────────────────────────────────┐`,
    `│  AI توافق: ${aiCons.padEnd(10)} ${ai.votes}/${ai.answered} | ثقة: ${avgConf}%  │`,
    `└────────────────────────────────┘`,
    ...buildRecommendation(pair, d, aiResults, news),
    ]),
    journalLine,
    ``,
    `<i>⚠️ للأغراض التعليمية فقط — ليس توصية مالية</i>`,
  ].filter(l=>l!=="").join("\n");
}

// ─── Auto-Signal Scanner ─────────────────────────────────────────────
// Scans the selected pairs × timeframes (one of each, or all = SCAN). A pair/TF
// becomes a signal when:
//   1) technical agreement ≥ minConsensus (share of strategies that took a side),
//   2) with AI: the AI plurality decision equals that direction and the winning
//      models' average confidence ≥ minAIConfidence;
//      without AI: the technical final decision equals that direction,
//   3) the safety gates pass (spread cost, high-impact news).
// Each sent signal starts a 4h cooldown for that pair/TF (only when SENT).
// ─── /backtest: replay the live binary signals on recent Dukascopy data ──
let backtestRunning = false;
let techBacktestStop = false;
function backtestReport(results: BacktestResult[]): string {
  const r0 = results[0];
  const m = WEIGHT_MODELS[r0.modelId];
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const pct = (x: number | null) => (x === null ? "—" : `${x.toFixed(1)}%`);
  const moe = (t: { win: number; loss: number }) => { const e = margin95(t as any); return e === null ? "" : ` ±${e.toFixed(1)}`; };
  const net = (t: any) => { const v = netStakes(t, BINARY_PAYOUT); return `${v >= 0 ? "+" : ""}${v.toFixed(1)}`; };
  const line = (name: string, t: any) => `${name}: <b>${t.n}</b> صفقة | فوز <b>${pct(winRate(t))}</b>${moe(t)}${t.tie ? ` | تعادل ${t.tie}` : ""} | صافي <b>${net(t)}</b> رهان`;
  const breakEven = Math.round(100 / (1 + BINARY_PAYOUT));
  const oldest = Math.min(...Object.values(r0.coveredFrom), r0.to);
  const out: string[] = [
    `<b>🧪 اختبار الإشارات على بيانات حديثة</b>`,
    `📡 المصدر: <code>Dukascopy</code> (نفس مصدر البوت الحي)`,
    `⚖️ النموذج: <b>${r0.modelId === "fast" ? "سريع" : "سكالب"}</b> ${m.tfs.join(" + ")} — مدة الصفقة <b>${r0.horizon} شموع</b> (${r0.lowTf})`,
    `📅 الفترة: ${day(Math.max(r0.from, oldest))} → ${day(r0.to)} (UTC)${oldest > r0.from + 86_400_000 ? ` <i>(المصدر أعاد أقل من ${r0.days} يوماً)</i>` : ""}`,
    `📊 نقطة التعادل: فوز ≥ ${breakEven}% (بعائد ${Math.round(BINARY_PAYOUT * 100)}%)`,
  ];
  for (const r of results) {
    const perDay = r.total.n / Math.max(1, r.days * 5 / 7);
    out.push(``, `<b>━━ درجة ${r.minGrade}${r.minGrade === WEIGHTS_MIN_GRADE ? " (الإعداد الحالي)" : " (للمقارنة)"} ━━</b>`,
      line("📈 الإجمالي", r.total),
      `≈ ${perDay.toFixed(1)} إشارة يومياً (أيام التداول)`,
      line("• ⚖️ أوزان", r.byMode.weights));
    if (r.modelId === "fast") out.push(line("• 🪤 فخ السيولة", r.byMode.trap));
  }
  const main = results.find(r => r.minGrade === WEIGHTS_MIN_GRADE) ?? r0;
  const pairs = Object.entries(main.byPair).sort((a, b) => b[1].n - a[1].n);
  if (pairs.length) {
    out.push(``, `<b>━━ حسب الزوج (درجة ${main.minGrade}) ━━</b>`);
    for (const [code, t] of pairs) out.push(`<code>${(PAIRS[code]?.label ?? code).padEnd(8)}</code> ${String(t.n).padStart(3)} صفقة | ${pct(winRate(t))} | ${net(t)}`);
  }
  const days = Object.entries(main.byDay).sort((a, b) => a[0].localeCompare(b[0]));
  if (days.length) {
    out.push(``, `<b>━━ حسب اليوم (درجة ${main.minGrade}) ━━</b>`);
    for (const [d, t] of days) out.push(`<code>${d}</code> ${String(t.n).padStart(3)} | ${pct(winRate(t))} | ${net(t)}`);
  }
  if (r0.skipped.length) out.push(``, `⚠️ بلا بيانات كافية: ${r0.skipped.join(", ")}`);
  out.push(``,
    `<i>يشمل مرشحات القمة/القاع، اتجاه 15m، وثقة النموذج الثانوي، مع صفقة واحدة مفتوحة لكل زوج والدخول عند الشمعة التالية. لا يشمل الأخبار وفيتو AI أو تأخر دورة المسح؛ لذلك عدد الفرص الحي أقل.</i>`,
    `<i>±: هامش الخطأ 95% — كلما زادت الصفقات صار الحكم أدق.</i>`);
  return out.join("\n");
}

let autoManualRunning = false;

/**
 * Every 20 graded HAYO ULTIMATE FUSION trades: their results (direct / G1 /
 * G2 / final loss) and the running total, with the martingale net in stakes.
 */
async function fusionReport(bot: TelegramBot, chatId: number): Promise<void> {
  const { getFusionClosedTrades, loadBotSetting, saveBotSetting } = await import("../hayo/db.js");
  const rows = await getFusionClosedTrades();
  const batches = Math.floor(rows.length / 20);
  let done = await loadBotSetting<number>("fusionReportBatches");
  if (typeof done !== "number") { await saveBotSetting("fusionReportBatches", batches); return; }
  const tally = (list: typeof rows) => {
    const step = (r: (typeof rows)[number]) => String(r.note ?? "").match(/;mg:(\w+)/)?.[1] ?? "";
    const c = { g0: 0, g1: 0, g2: 0, l: 0, t: 0, net: 0 };
    for (const r of list) {
      const st = step(r); c.net += Number(r.outcomeR ?? 0);
      if (st === "G0") c.g0++; else if (st === "G1") c.g1++; else if (st === "G2") c.g2++; else if (st === "T") c.t++; else c.l++;
    }
    return c;
  };
  const pct = (a: number, n: number) => (n ? `${(100 * a / n).toFixed(0)}%` : "—");
  const sgn = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}`;
  while (done < batches) {
    const batch = tally(rows.slice(done * 20, done * 20 + 20));
    const all = tally(rows.slice(0, (done + 1) * 20)), nAll = (done + 1) * 20 - all.t, nB = 20 - batch.t;
    await sendHtmlSafe(bot, chatId, [
      `📊 <b>HAYO ULTIMATE FUSION — نتائج الصفقات ${done * 20 + 1}–${done * 20 + 20}</b>`,
      `✅ ربح مباشر: <b>${batch.g0}</b>`,
      `🔁 ربح بالمضاعفة الأولى: <b>${batch.g1}</b>`,
      `🔁 ربح بالمضاعفة الثانية: <b>${batch.g2}</b>`,
      `❌ خسارة: <b>${batch.l}</b>${batch.t ? ` | ⚪ تعادل: ${batch.t}` : ""}`,
      `🎯 الربح المباشر ${pct(batch.g0, nB)} | مع مضاعفتين ${pct(batch.g0 + batch.g1 + batch.g2, nB)}`,
      `💰 الصافي: <b>${sgn(batch.net)}</b> رهان (عائد ${Math.round(BINARY_PAYOUT * 100)}%)`,
      ``,
      `📈 الإجمالي (${(done + 1) * 20} صفقة): مباشر ${pct(all.g0, nAll)} | مع مضاعفتين ${pct(all.g0 + all.g1 + all.g2, nAll)} | صافي ${sgn(all.net)} رهان`,
    ].join("\n"));
    done++;
    await saveBotSetting("fusionReportBatches", done);
  }
}

interface ScanSummary { checked: number; sent: number; busy?: boolean; lines: string[] }

/**
 * Binary scan phase: "pre" = 8 s before a minute closes (HAYO FUSION pre-alert
 * on the forming candle); "post" = 3 s after a minute opens (engines that read
 * the candle that just closed: technical analysis, trap/box, TMA/SR, weights);
 * "all" = both (manual scan, forex mode).
 */
type ScanPhase = "all" | "pre" | "post";
let lastFusionReportCheck = 0;
const scanRunning: Record<ScanPhase, boolean> = { all: false, pre: false, post: false };
const autoScanErrLoggedAt = new Map<string, number>();

async function runAutoScan(bot: TelegramBot, ownerChatId: number, lastSignalTimeLocal: Map<string, number>, manual = false, phase: ScanPhase = "all"): Promise<ScanSummary> {
  const summary: ScanSummary = { checked: 0, sent: 0, lines: [] };
  if (!autoConfig.enabled && !manual) return summary;
  if (manual ? autoManualRunning : scanRunning[phase]) { summary.busy = true; return summary; }
  void refreshCalibrations();                        // calibrated models (cached, re-read every 10 min)
  if (manual) autoManualRunning = true; else scanRunning[phase] = true;
  try {
    const { pairs, timeframes, minConsensus, minAIConfidence, useAI } = autoConfig;
    if (phase !== "pre") console.log(`[AutoScan] Scanning ${pairs.length} pairs × ${timeframes.length} TFs (${useAI ? "AI" : "technical"})`);
    // Binary mode scans pairs in parallel (6 at a time) so every pair and
    // timeframe fits inside one 1-minute pass; forex keeps the paced sequence.
    const scanPair = async (pair: string) => {
      for (const tf of timeframes) {
        if (!TIMEFRAMES[tf] || !PAIRS[pair]) continue;
        const key = `${pair}:${tf}`;
        const label = `${PAIRS[pair].label} ${tf}`;
        // Binary: a new trade may open once the previous one expired.
        const tfMin = TF_MINUTES[tf] ?? 1;
        const busy = !autoConfig.binary
          ? Date.now() - (lastSignalTimeLocal.get(key) || 0) < SIGNAL_COOLDOWN_MS
          : false; // binary strategy locks are isolated below per engine
        if (busy) {
          summary.lines.push(`⏸️ ${label}: ${autoConfig.binary ? "الصفقة الثنائية السابقة لم تنتهِ بعد" : "أُرسلت إشارة خلال آخر 4 ساعات"}`);
          continue;
        }
        try {
          if (autoConfig.binary) {
            // Independent port of the indicator's breaker-box engine. A stretched
            // entry is classified as the opposite liquidity-trap signal by the
            // source rule (Trap_Hide_Original=true); otherwise it is the box entry.
            // Both are evaluated on the latest fully closed candle and never wait
            // for the weighted model or its AI gate.
            const fusionData = await fetchMarket(pair, TIMEFRAMES[tf]);
            summary.checked++;
            const bars = Array.isArray(fusionData.candles) ? fusionData.candles : [];
            // 🎯 Main engine: the owner's HAYO ULTIMATE FUSION indicator (causal port). Like the
            // indicator's pre-alert, it reads the FORMING candle in its last seconds
            // (the live price as its close — RSI and its bands use closes only) and
            // tells the owner to enter on the NEXT candle for 1 candle. The journal
            // grades that next candle like the indicator (direct / G1 / G2).
            const tfMs = tfMin * 60_000;
            const lastClosedMs = Number(bars[bars.length - 1]?.time) * 1000;
            const formingMs = Math.floor(Date.now() / tfMs) * tfMs;
            const closesInMs = formingMs + tfMs - Date.now();
            const live = fusionData as any;
            const livePx = Number(live.livePrice);
            const fusion = autoConfig.fusion;
            if (phase !== "post" && autoConfig.binaryUseFusion && !live.poorData && bars.length >= fusionWarmup(fusion) + 2 && livePx > 0
                && Date.now() - Number(live.liveAt) < 15_000
                && lastClosedMs + tfMs === formingMs && (autoConfig.fusionAlertDot || closesInMs <= 20_000)) {
              const asRsiBars = (d: any): FusionBar[] => (d?.candles || []).map((c: any) => ({
                open: c.open, high: c.high, low: c.low, close: c.close, time: Number(c.time) * 1000,
              }));
              const prevClose = Number(bars[bars.length - 1].close);
              // The forming candle exactly as the chart draws it when the live stream saw
              // it from its first tick; otherwise approximated from the last close.
              const tickBar = liveBar(PAIRS[pair].tdSymbol, formingMs, tfMs);
              const chartBars = [...asRsiBars(fusionData), tickBar ? { ...tickBar, close: livePx, time: formingMs } : {
                open: prevClose, high: Math.max(prevClose, livePx), low: Math.min(prevClose, livePx), close: livePx, time: formingMs,
              }];
              const htfKey = FUSION_HTF[tf];
              const htfData: any = htfKey && TIMEFRAMES[htfKey] ? await fetchMarket(pair, TIMEFRAMES[htfKey]).catch(() => null) : null;
              const stratKey = `${key}:fusion`;
              const latched = fusionLatched.get(stratKey) ?? new Map<number, 1 | -1>();
              const ev = latched.has(formingMs) ? null
                : lastBarFusionSignal(chartBars, htfData && !htfData.poorData ? asRsiBars(htfData) : null, fusion, latched);
              if (ev && fusionSignalSeenAt.get(stratKey) !== formingMs) {
                fusionSignalSeenAt.set(stratKey, formingMs);
                latched.set(formingMs, ev.dir === "BUY" ? 1 : -1);
                const oldest = Number(chartBars[0]?.time) || 0;
                for (const t of latched.keys()) if (t < oldest) latched.delete(t);
                fusionLatched.set(stratKey, latched);
                const rec: any = { dir: ev.dir, entry: livePx, sl: livePx, tp: livePx, conf: ev.votes * 20, expiry: 1 };
                await journalRecommendation(pair, TIMEFRAMES[tf].interval, rec, "tg-fusion", undefined,
                  `FUSION;votes:${ev.votes};rsi:${ev.engines.join("+")}`);
                // Plain alert only: pair, timeframe, direction, 1-candle expiry.
                const isBuy = ev.dir === "BUY";
                await sendHtmlSafe(bot, ownerChatId, [
                  `🎯 <b>HAYO ULTIMATE FUSION</b>`,
                  `💱 ${PAIRS[pair].label} | ⏱ ${TIMEFRAMES[tf].label}`,
                  isBuy ? `🟢 <b>شراء (CALL)</b>` : `🔴 <b>بيع (PUT)</b>`,
                  `⏭ <b>NEXT CANDLE</b> — ادخل مع بداية الشمعة التالية`,
                  `⏰ وقت الدخول: <b>${localAndUtc(formingMs + tfMs).slice(0, 5)}</b> (بعد ${closesInMs > 90_000 ? `${Math.round(closesInMs / 60_000)} د` : `${Math.max(1, Math.round(closesInMs / 1000))} ث`})`,
                  `⌛ المدة: شمعة واحدة (${tfMin} د)`,
                ].join("\n"));
                summary.sent++;
                summary.lines.push(`🚨 ${label}: HAYO FUSION — ${ev.dir === "BUY" ? "شراء" : "بيع"} (${ev.votes}/5) — أُرسلت`);
              }
            }
            if (phase === "pre") continue;                       // closed-candle engines run after the close
            // 📊 Technical analysis (the same unified verdict as the manual
            // analysis) on the candle that just closed: a signal when the
            // regime-weighted agreement ≥ the chosen threshold and every gate
            // passes. Checked once per candle, right after it closes.
            if (autoConfig.binaryUseTech && !(fusionData as any).poorData && closedBarAgeMs(fusionData, tfMin) < 20_000) {
              const pre = technicalVerdict({ strategies: (fusionData as any).strategies, filters: (fusionData as any).filters, adx: (fusionData as any).ADX ?? null, minAgreement: autoConfig.minConsensus });
              const stratKey = `${key}:tech`;
              const candleTime = Number(bars[bars.length - 1]?.time) * 1000;
              // Binary engine: the PROFESSIONAL report decides (higher + selected + lower
              // frame, structure, trendlines, levels): ONE short message with a binary
              // section (immediate entry only) and a forex section (full plan).
              if (pre.lean !== "NEUTRAL" && fusionSignalSeenAt.get(stratKey) !== candleTime && Date.now() >= (binaryBusyUntil.get(stratKey) ?? 0)) {
                fusionSignalSeenAt.set(stratKey, candleTime);
                const news = await fetchEconomicNews(pair);
                const r = await sendProAutoSignal(bot, ownerChatId, { pair, tf, d: { ...fusionData }, news, useAI: false /* binary needs speed: no 30–90 s AI round */, label, summary });
                if (r.binary || r.forex) binaryBusyUntil.set(stratKey, Date.now() + Math.max(r.expiryMin, tfMin) * 60_000);
              }
            }
            if (!(fusionData as any).poorData && bars.length >= 150 && (autoConfig.binaryUseTrap || autoConfig.binaryUseBox)) {
              const event = lastBarBoxOrTrap(bars, { useHz: true, point: Math.pow(10, -PAIRS[pair].decimals) });
              const sigHourUtc = new Date(Number(bars[bars.length - 1]?.time) * 1000).getUTCHours();
              const offSession = event?.kind === "trap" && TRAP_SESSION_TFS.has(tf) && TRAP_SKIP_UTC_HOURS.has(sigHourUtc);
              if (offSession) summary.lines.push(`🌙 ${label}: فخ السيولة خارج الجلسة (${sigHourUtc}:00 UTC) — لم تُرسل`);
              if (event && !offSession && (event.kind === "trap" ? autoConfig.binaryUseTrap : autoConfig.binaryUseBox)) {
                const stratKey = `${key}:fusion-${event.kind}`;
                const candleTime = Number(bars[bars.length - 1]?.time) * 1000;
                if (candleTime > 0 && fusionSignalSeenAt.get(stratKey) !== candleTime && Date.now() >= (binaryBusyUntil.get(stratKey) ?? 0)) {
                  const expiry = autoConfig.binaryExpiry || (event.kind === "trap" ? TRAP_EXPIRY_BY_TF[tf] ?? 1 : 5);
                  const strategyName = event.kind === "trap" ? "فخ تجميع السيولة" : "صناديق كاسر الاتجاه";
                  const at = typeof (fusionData as any).liveAt === "number" ? (fusionData as any).liveAt : Date.now();
                  const rec: any = { dir: event.dir, entry: fusionData.price, sl: fusionData.price, tp: fusionData.price, conf: Math.round(event.boxScore), expiry };
                  await journalRecommendation(pair, TIMEFRAMES[tf].interval, rec, event.kind === "trap" ? "tg-trap" : "tg-box", undefined,
                    `${strategyName};boxScore:${Math.round(event.boxScore)};vc:${event.vc.toFixed(2)}`);
                  const chart = await renderPairChart(pair, tf, fusionData);
                  const fullText = [
                    `<b>🎰 ${strategyName} — المحرك الثاني</b>`,
                    `${PAIRS[pair].label} | ${TIMEFRAMES[tf].label}`,
                    `الإشارة من آخر شمعة مكتملة.`,
                    `نوع الإشارة: ${event.kind === "trap" ? "انعكاس الفخ عن اتجاه الصندوق" : "دخول الصندوق مع اتجاهه"}.`,
                    `درجة شروط الصندوق: ${Math.round(event.boxScore)} من 100 | قيمة VC: ${event.vc.toFixed(2)}`,
                    `مدة الصفقة: ${expiry} شموع.`,
                  ].join("\n");
                  await sendCompactSignal(bot, ownerChatId, {
                    title: `🎰 ${strategyName} — المحرك الثاني`, pair, tf, dir: event.dir,
                    entry: fusionData.price, fmt: fusionData.fmt, strengthPct: Math.round(event.boxScore),
                    strengthNote: `درجة شروط ${event.kind === "trap" ? "الفخ" : "الصندوق"}`, at,
                    binary: { candles: expiry, tfMin },
                  }, fullText, chart, `📸 ${PAIRS[pair].label} | ${tf} — ${strategyName}`);
                  fusionSignalSeenAt.set(stratKey, candleTime);
                  binaryBusyUntil.set(stratKey, Date.now() + expiry * tfMin * 60_000);
                  summary.sent++;
                  summary.lines.push(`🚨 ${label}: ${strategyName} — ${event.dir === "BUY" ? "شراء" : "بيع"} — أُرسلت`);
                }
              }
            }
            // Engine 1: TMA band excursion + active MTF horizontal/trend S/R.
            // It is scanned and throttled independently from the SMC engine.
            const srKeys = ["1m", "5m", "15m"] as const;
            const srData = autoConfig.binaryUseTmaSr ? await Promise.all(srKeys.map(k => tf === k ? Promise.resolve(fusionData) : fetchMarket(pair, TIMEFRAMES[k]))) : [];
            if (autoConfig.binaryUseTmaSr && !(fusionData as any).poorData && srData.every(d => !(d as any).poorData)) {
              const asTmaBars = (d: any): TmaSrBar[] => (d.candles || []).map((c: any) => ({
                open: c.open, high: c.high, low: c.low, close: c.close, time: Number(c.time) * 1000,
              }));
              const event = lastBarTmaSrSignal(asTmaBars(fusionData), asTmaBars(srData[0]), asTmaBars(srData[1]), asTmaBars(srData[2]));
              if (event) {
                const stratKey = `${key}:fusion-tma-sr`;
                const candleTime = Number(bars[bars.length - 1]?.time) * 1000;
                if (candleTime > 0 && fusionSignalSeenAt.get(stratKey) !== candleTime && Date.now() >= (binaryBusyUntil.get(stratKey) ?? 0)) {
                  const expiry = autoConfig.binaryExpiry || 5;
                  const at = typeof (fusionData as any).liveAt === "number" ? (fusionData as any).liveAt : Date.now();
                  const rec: any = { dir: event.dir, entry: fusionData.price, sl: fusionData.price, tp: fusionData.price, conf: 0, expiry };
                  await journalRecommendation(pair, TIMEFRAMES[tf].interval, rec, "tg-tmasr", undefined,
                    `TMA/SR;level:${event.level};levelType:${event.levelType};adx:${event.adx.toFixed(1)}`);
                  const chart = await renderPairChart(pair, tf, fusionData);
                  const fullText = [
                    `<b>🎰 TMA + S/R Confluence — المحرك الأول</b>`,
                    `${PAIRS[pair].label} | ${TIMEFRAMES[tf].label}`,
                    `إشارة من آخر شمعة مكتملة بعد امتداد قناة TMA وملامسة ${event.levelType === "horizontal" ? "مستوى أفقي" : "خط اتجاه"}.`,
                    `مستوى التوافق: <code>${fusionData.fmt(event.level)}</code> | حد TMA: <code>${fusionData.fmt(event.band)}</code>`,
                    `ADX(${10}): ${event.adx.toFixed(1)} | EMA(50) يحدد اتجاه الإشارة عند تجاوز ADX مستوى 20.`,
                    `مدة الصفقة: ${expiry} شموع.`,
                  ].join("\n");
                  await sendCompactSignal(bot, ownerChatId, {
                    title: "🎰 TMA + S/R Confluence — المحرك الأول", pair, tf, dir: event.dir,
                    entry: fusionData.price, fmt: fusionData.fmt, at,
                    binary: { candles: expiry, tfMin },
                  }, fullText, chart, `📸 ${PAIRS[pair].label} | ${tf} — TMA/S-R Confluence`);
                  fusionSignalSeenAt.set(stratKey, candleTime);
                  binaryBusyUntil.set(stratKey, Date.now() + Math.max(expiry, 20) * tfMin * 60_000);
                  summary.sent++;
                  summary.lines.push(`🚨 ${label}: TMA + S/R — ${event.dir === "BUY" ? "شراء" : "بيع"} — أُرسلت`);
                }
              }
            }
            if (!autoConfig.binaryUseWeights) continue;
            // Binary options can optionally include the legacy weighting model.
            const modelId = BINARY_MODEL_BY_TF[tf];
            if (!modelId || !WEIGHT_MODELS[modelId]) {
              summary.lines.push(`➖ ${label}: الخيارات الثنائية تعمل بنظام الأوزان على فريم 1م و5م فقط`);
              continue;
            }
            if (!WEIGHTED_ASSETS.has(pair)) {
              summary.lines.push(`➖ ${label}: ⚖️ نموذج الأوزان مدرَّب على العملات والذهب فقط`);
              continue;
            }
            if (Date.now() < (binaryBusyUntil.get(`${key}:weights`) ?? 0)) continue;
            // the three timeframes in parallel (mostly cache hits) so a full
            // scan fits in about a minute and every 1m candle gets checked
            const datas: any[] = await Promise.all(WEIGHT_MODELS[modelId].tfs.map(k => fetchMarket(pair, TIMEFRAMES[k])));
            summary.checked++;
            const r = await weightedSignal(bot, ownerChatId, pair, modelId, datas, WEIGHT_MODELS[modelId].tfs,
              { useAI, summary, title: "🎰 خيار ثنائي — نظام الأوزان", expiryOverride: autoConfig.binaryExpiry || undefined, origin: "auto" });
            if (r.sent) binaryBusyUntil.set(`${key}:weights`, Date.now() + r.expiryMs);
            continue;
          }
          await new Promise(r => setTimeout(r, 1500)); // rate limit between requests
          const d = await fetchMarket(pair, TIMEFRAMES[tf]);
          summary.checked++;
          if ((d as any).poorData) {
            summary.lines.push(`⚠️ ${label}: بيانات غير صالحة من ${(d as any).dataSource} (${(d as any).qualityNote}) — تم التخطي`);
            continue;
          }
          // Forex auto-signals: the PROFESSIONAL report decides (same engine as the
          // manual analysis). Judged once per closed bar; only plans graded in
          // HAYO_AUTO_PRO_GRADES (default A) go out; AI (if on) confirms or vetoes.
          if (!autoConfig.binary) {
            const proKey = `${key}:pro`, barT = String((d as any).datetime ?? "");
            if (proSeenBar.get(proKey) === barT) continue;
            proSeenBar.set(proKey, barT);
            const news = await fetchEconomicNews(pair);
            const r = await sendProAutoSignal(bot, ownerChatId, { pair, tf, d, news, useAI, label, summary });
            if (r.binary || r.forex) lastSignalTimeLocal.set(key, Date.now());
            continue;
          }
          // Cheap pre-check on the unified verdict before news / HTF / AI calls.
          const pre = technicalVerdict({ strategies: d.strategies, filters: d.filters, adx: (d as any).ADX ?? null, minAgreement: minConsensus });
          // …unless a calibrated model covers this pair/TF: then IT decides.
          if (pre.evidence.length && (autoConfig.binary || !activeCalibrations(tf).some(c => c.oos.pairs.includes(pair)))) {
            summary.lines.push(`➖ ${label}: ${pre.evidence[0]} (${pre.agreement}%)`);
            continue;
          }

          const [news, chart, htfBias] = await Promise.all([fetchEconomicNews(pair), renderPairChart(pair, tf, d), computeHtfBias(pair, tf)]);
          (d as any).htfBias = htfBias;
          let rec: Recommendation;
          let msg: string;
          if (useAI) {
            const aiResults = await runAI(pair, tf, d, news, chart, htfBias);
            rec = computeRecommendation(pair, d, aiResults, news, { minAgreement: minConsensus, tf });
            const ai = aiConsensus(aiResults);
            if (rec.dir === "HOLD" || ai.avgConf < minAIConfidence) {
              summary.lines.push(`🤖 ${label}: فني ${pre.lean === "BUY" ? "شراء" : "بيع"} ${pre.agreement}% لكن قرار AI ${rec.dir === "BUY" ? "شراء" : rec.dir === "SELL" ? "بيع" : "انتظار"} (ثقة ${ai.avgConf}%)${rec.blockers.length ? " — " + rec.blockers[0] : ""}`);
              continue;
            }
            await journalRecommendation(pair, TIMEFRAMES[tf].interval, rec, autoConfig.binary ? "tg-bin" : "tg-auto");
            msg = buildAIMsg(pair, tf, d, aiResults, true, news, htfBias, await journalStatsLine(autoConfig.binary));
          } else {
            rec = computeRecommendation(pair, d, [], news, { minAgreement: minConsensus, tf });
            if (rec.dir === "HOLD") {
              summary.lines.push(`⛔ ${label}: ${rec.blockers[0] || "القرار الفني النهائي انتظار"}`);
              continue;
            }
            await journalRecommendation(pair, TIMEFRAMES[tf].interval, rec, autoConfig.binary ? "tg-bin" : "tg-auto-tech");
            msg = buildQuickMsg(pair, tf, d, news, await journalStatsLine(autoConfig.binary), autoConfig.binary ? `🎰 <b>إشارة خيار ثنائي — تحليل فني (بدون AI)</b>` : `🔔 <b>إشارة تلقائية — تحليل فني (بدون AI)</b>`);
          }

          if (autoConfig.binary) binaryBusyUntil.set(key, Date.now() + (rec.expiry ?? 5) * tfMin * 60_000);
          else lastSignalTimeLocal.set(key, Date.now());
          summary.sent++;
          summary.lines.push(`🚨 ${label}: ${rec.dir === "BUY" ? "🟢 شراء" : "🔴 بيع"} — أُرسلت إشارة`);
          console.log(`[AutoScan] 🚨 Signal: ${key} ${rec.dir} (tech ${rec.tech?.agreement ?? 0}%)`);
          await sendCompactSignal(bot, ownerChatId, {
            title: `📈 إشارة تلقائية${useAI ? " — AI" : " — فني"}`, pair, tf, dir: rec.dir as "BUY" | "SELL",
            entry: rec.entry, fmt: d.fmt, strengthPct: rec.conf,
            strengthNote: rec.decision?.source === "calibrated" ? `(فوز مُقاس للنموذج، متوسط ${fmtR(rec.decision.expectancyR ?? 0)})` : useAI ? "(اقتناع AI — ليست نسبة فوز)" : "(توافق الأدلة — ليست نسبة فوز)",
            at: typeof (d as any).liveAt === "number" ? (d as any).liveAt : Date.now(),
            forex: { sl: rec.sl },
          }, msg, chart, `📸 ${PAIRS[pair].label} | ${tf} — الشارت الحي${useAI ? " الذي قرأته نماذج AI" : ""}`);
        } catch (err: any) {
          summary.lines.push(`⚠️ ${label}: خطأ في البيانات`);
          // The dot scan runs every few seconds: log a failing pair/TF once a minute.
          const logKey = `${key}:${err.message}`;
          if (Date.now() - (autoScanErrLoggedAt.get(logKey) ?? 0) > 60_000) {
            autoScanErrLoggedAt.set(logKey, Date.now());
            console.error(`[AutoScan] ${key} error:`, err.message);
          }
        }
      }
    };
    const queue = [...pairs];
    const workers = Array.from({ length: autoConfig.binary ? Math.min(6, queue.length) : 1 }, async () => {
      for (let p = queue.shift(); p !== undefined; p = queue.shift()) await scanPair(p);
    });
    await Promise.all(workers);
    if (!manual && phase !== "post" && Date.now() - lastFusionReportCheck >= 60_000) {
      lastFusionReportCheck = Date.now();
      await fusionReport(bot, ownerChatId).catch(err => console.warn("[Fusion] report failed:", err?.message));
    }
  } finally {
    if (manual) autoManualRunning = false; else scanRunning[phase] = false;
  }
  return summary;
}

function restartAutoScanner(bot: TelegramBot, ownerChatId: number, lastSignalTimeLocal: Map<string, number>) {
  for (const t of autoScanTimers) { clearInterval(t); clearTimeout(t); }
  autoScanTimers = [];
  if (!autoConfig.enabled) return;
  const interval = autoConfig.binary ? 1 : autoConfig.intervalMinutes;
  const ms = interval * 60 * 1000;
  console.log(`[AutoScan] Started — interval ${interval}min, pairs: ${autoConfig.pairs.join(",")}, TFs: ${autoConfig.timeframes.join(",")}`);
  if (autoConfig.binary) {
    // Binary scans are minute-aligned: the HAYO FUSION pre-alert 8 s BEFORE each
    // minute closes (its NEXT CANDLE alert lands before the entry candle opens),
    // and the closed-candle engines 3 s AFTER a minute opens.
    const aligned = (offset: number, phase: ScanPhase) => {
      let delay = 60_000 - (Date.now() % 60_000) + offset;
      if (delay < 1_000) delay += 60_000;
      autoScanTimers.push(setTimeout(() => {
        runAutoScan(bot, ownerChatId, lastSignalTimeLocal, false, phase);
        autoScanTimers.push(setInterval(() => runAutoScan(bot, ownerChatId, lastSignalTimeLocal, false, phase), ms));
      }, delay));
    };
    const closedEngines = autoConfig.binaryUseTech || autoConfig.binaryUseTrap || autoConfig.binaryUseBox || autoConfig.binaryUseTmaSr || autoConfig.binaryUseWeights;
    if (autoConfig.binaryUseFusion && autoConfig.fusionAlertDot) {
      // Dot mode: re-read the forming candle every 2 s (stream) / 10 s and alert the moment
      // the signal appears (once per candle), like the indicator's alert dot.
      // With the live stream the scan needs no network (closed candles are cached
      // for the whole bar, the price is in memory): every 2 s. Without it, every
      // 10 s so the polled feed is not throttled.
      let lastPre = 0;
      const dotScan = () => {
        if (!liveFeedActive() && Date.now() - lastPre < 9_500) return;
        lastPre = Date.now();
        runAutoScan(bot, ownerChatId, lastSignalTimeLocal, false, "pre");
      };
      autoScanTimers.push(setTimeout(dotScan, 2_000));
      autoScanTimers.push(setInterval(dotScan, 2_000));
    } else if (autoConfig.binaryUseFusion) aligned(-8_000, "pre");
    if (closedEngines || !autoConfig.binaryUseFusion) aligned(3_000, "post");
    return;
  }
  // Run once immediately
  autoScanTimers.push(setTimeout(() => runAutoScan(bot, ownerChatId, lastSignalTimeLocal), 2000));
  autoScanTimers.push(setInterval(() => runAutoScan(bot, ownerChatId, lastSignalTimeLocal), ms));
}

// ─── Convergence Config ──────────────────────────────────────────────
export type ConvergencePreset = "fast" | "scalp" | "mid" | "long";
interface ConvergenceConfig {
  enabled: boolean;
  intervalMinutes: number;
  preset: ConvergencePreset;   // which 3 timeframes must agree
  pairs: string[];             // pairs to scan (one, several, or all = SCAN)
  useAI: boolean;              // AI plurality must confirm the match
}
let convergenceConfig: ConvergenceConfig = { enabled: true, intervalMinutes: 5, preset: "fast", pairs: Object.keys(PAIRS), useAI: true };
// ─── Settings persistence (DB) ────────────────────────────────────────
// Auto-signal and convergence settings are saved on every change and restored
// on startup, so a redeploy/restart keeps what the owner configured.
// Saves run strictly one after another and read the CURRENT config when they
// execute, so rapid button presses can't land out of order on the DB pool and
// leave an older snapshot as the final value.
let persistChain: Promise<void> = Promise.resolve();
function persistSetting(key: string, current: () => unknown): void {
  persistChain = persistChain
    .then(async () => { const m = await import("../hayo/db.js"); await m.saveBotSetting(key, current()); })
    .catch(() => {});
}
function persistAutoConfig(): void { persistSetting("autoConfig", () => autoConfig); }
function persistConvergenceConfig(): void { persistSetting("convergenceConfig", () => convergenceConfig); }
async function loadPersistedBotSettings(): Promise<void> {
  try {
    const { loadBotSetting } = await import("../hayo/db.js");
    const a = await loadBotSetting<Partial<AutoConfig>>("autoConfig");
    if (a && typeof a === "object") {
      autoConfig = {
        ...defaultAutoConfig, ...a,
        pairs: Array.isArray(a.pairs) ? a.pairs.filter(p => PAIRS[p]) : defaultAutoConfig.pairs,
        timeframes: Array.isArray(a.timeframes) ? a.timeframes.filter(t => TIMEFRAMES[t]) : defaultAutoConfig.timeframes,
        fusion: normalizeFusion(a.fusion),
      };
    }
    const c = await loadBotSetting<Partial<ConvergenceConfig>>("convergenceConfig");
    if (c && typeof c === "object") {
      convergenceConfig = {
        ...convergenceConfig, ...c,
        preset: c.preset && CONVERGENCE_PRESETS[c.preset] ? c.preset : convergenceConfig.preset,
        pairs: Array.isArray(c.pairs) ? c.pairs.filter(p => PAIRS[p]) : convergenceConfig.pairs,
      };
    }
    console.log(`[Settings] restored — auto: ${autoConfig.enabled ? "on" : "off"} (${autoConfig.pairs.length} pairs × ${autoConfig.timeframes.length} TFs, ${autoConfig.useAI ? "AI" : "tech"}), convergence: ${convergenceConfig.enabled ? "on" : "off"} (${convergenceConfig.preset}, ${convergenceConfig.pairs.length} pairs, ${convergenceConfig.useAI ? "AI" : "tech"})`);
  } catch (err: any) {
    console.error("[Settings] restore failed — using defaults:", err.message);
  }
}

/** The three timeframes that must agree, lowest → highest. Analysis/AI/chart use the highest. */
const CONVERGENCE_PRESETS: Record<ConvergencePreset, { keys: [string, string, string]; label: string }> = {
  fast: { keys: ["1m", "5m", "15m"], label: "سريع: 1م + 5م + 15م ⚖️ أوزان" },
  scalp: { keys: ["5m", "15m", "1h"], label: "سكالب: 5م + 15م + 1س ⚖️ أوزان" },
  mid:  { keys: ["15m", "1h", "4h"], label: "متوسط: 15م + 1س + 4س" },
  long: { keys: ["1h", "4h", "1d"],  label: "طويل: 1س + 4س + يومي" },
};
/** Presets decided by the learned weighting model (hayo/weights-model.ts). */
/** Auto-signal binary mode: which weighting model serves each low timeframe. */
const BINARY_MODEL_BY_TF: Record<string, string> = { "1m": "fast", "5m": "scalp" };
const WEIGHTED_ASSETS = new Set(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD"]);
let convergenceTimer: NodeJS.Timeout | null = null;
const convergenceCooldown = new Map<string, number>();
const CONVERGENCE_COOLDOWN_MS = 60 * 60 * 1000;

export interface ConvergenceSignal {
  pair: string;
  flag: string;
  direction: "BUY" | "SELL";
  avgPct: number;
  aiConfidence: number;
  aiModels: number;
  totalModels: number;
  price: string;
  timestamp: string;
  tfDetails: { tf: string; direction: string; pct: number; buys: number; sells: number }[];
  aiDetails: { name: string; icon: string; signal: string; confidence: number; entry: string; sl: string; tp: string; reasoning: string }[];
  newsWarnings: string[];
}

const convergenceSignals: ConvergenceSignal[] = [];
const MAX_CONVERGENCE_SIGNALS = 50;
const convergenceSignalBars = new Map<string, number>();

export function getConvergenceConfig() { return { ...convergenceConfig }; }
let _botRef: TelegramBot | null = null;
let _ownerRef: number = 0;
export function setConvergenceConfig(patch: Partial<ConvergenceConfig>) {
  if (patch.enabled !== undefined) convergenceConfig.enabled = patch.enabled;
  if (patch.intervalMinutes !== undefined) convergenceConfig.intervalMinutes = patch.intervalMinutes;
  if (patch.preset !== undefined && CONVERGENCE_PRESETS[patch.preset]) convergenceConfig.preset = patch.preset;
  if (patch.useAI !== undefined) convergenceConfig.useAI = patch.useAI;
  if (patch.pairs !== undefined) convergenceConfig.pairs = patch.pairs.filter(p => PAIRS[p]);
  persistConvergenceConfig();
  if (_botRef && _ownerRef) restartConvergenceScanner(_botRef, _ownerRef);
}
export function getConvergenceSignals() { return [...convergenceSignals]; }
export function triggerConvergenceScan() { return _triggerConvergenceScanRef; }
export async function sendTestConvergenceSignal() {
  if (!_botRef || !_ownerRef) return "Bot not initialized";
  const testSignal: ConvergenceSignal = {
    pair: "XAUUSD", flag: "🥇", direction: "BUY",
    avgPct: 82, aiConfidence: 78, aiModels: 2, totalModels: 3,
    price: "3,245.50", timestamp: new Date().toISOString(),
    tfDetails: [
      { tf: "1m", direction: "BUY", pct: 78, buys: 6, sells: 2 },
      { tf: "5m", direction: "BUY", pct: 85, buys: 7, sells: 1 },
      { tf: "15m", direction: "BUY", pct: 83, buys: 7, sells: 1 },
    ],
    aiDetails: [
      { name: "GPT-4o", icon: "🧠", signal: "BUY", confidence: 82, entry: "3,244.00", sl: "3,238.00", tp: "3,260.00", reasoning: "اختراق مقاومة + RSI صاعد + MACD إيجابي" },
      { name: "Claude", icon: "🤖", signal: "BUY", confidence: 75, entry: "3,245.00", sl: "3,239.00", tp: "3,258.00", reasoning: "زخم صعودي قوي مدعوم بالمتوسطات" },
      { name: "Gemini", icon: "💎", signal: "SELL", confidence: 45, entry: "", sl: "", tp: "", reasoning: "إشارة غير مؤكدة" },
    ],
    newsWarnings: [],
  };
  convergenceSignals.unshift(testSignal);
  if (convergenceSignals.length > MAX_CONVERGENCE_SIGNALS) convergenceSignals.length = MAX_CONVERGENCE_SIGNALS;

  const tfDetails = testSignal.tfDetails.map(t =>
    `<code>${t.tf.padEnd(4)}</code> ${t.direction === "BUY" ? "🟢" : "🔴"} ${t.direction} <code>${t.pct}%</code> (${t.buys}🟢 ${t.sells}🔴)`
  ).join("\n");
  const aiDetails = testSignal.aiDetails.map((r: any) => {
    if (r.signal === "ERROR") return `${r.icon} <b>${r.name}</b>: ⚠️ غير متاح`;
    return [
      `${r.icon} <b>${r.name}</b>: ${r.signal === "BUY" ? "🟢 شراء" : r.signal === "SELL" ? "🔴 بيع" : "🟡 انتظار"} <code>${r.confidence}%</code>`,
      `   🎯 دخول <code>${escHtml(r.entry)}</code> | SL <code>${escHtml(r.sl)}</code> | TP <code>${escHtml(r.tp)}</code>`,
      `   💬 <i>${r.reasoning}</i>`,
    ].join("\n");
  }).join("\n");

  const msg = [
    `🎯🎯🎯 <b>تطابق كامل!</b> 🎯🎯🎯`,
    ``,
    `🥇 <b>XAUUSD — الذهب</b> — 🟢 شراء قوية`,
    `💰 السعر: <b>3,245.50</b>`,
    ``,
    `<b>━━ 📊 تطابق 3 فريمات ━━</b>`,
    tfDetails,
    `📊 متوسط التوافق: <b>82%</b>`,
    ``,
    `<b>━━ 🤖 تأكيد AI (2/3 نموذج) ━━</b>`,
    aiDetails,
    ``,
    `┌──────────────────────────────────┐`,
    `│  🎯 التطابق: 🟢 شراء  ثقة AI: 78%  │`,
    `│  3/3 فريمات متطابقة             │`,
    `└──────────────────────────────────┘`,
    ``,
    `<i>⚠️ إشارة اختبار — للتحقق من عمل النظام</i>`,
  ].join("\n");

  await _botRef.sendMessage(_ownerRef, msg, { parse_mode: "HTML" });
  console.log("[Test] ✅ Test convergence signal sent to Telegram");
  return "sent";
}

let _triggerConvergenceScanRef: (() => Promise<void>) | null = null;

const convergenceTfs = (): { key: string; cfg: TfConfig }[] =>
  CONVERGENCE_PRESETS[convergenceConfig.preset].keys.map(key => ({ key, cfg: TIMEFRAMES[key] }));

// A full scan (all pairs × 3 TFs, throttled for API limits) can outlast the
// interval; without this guard setInterval stacked concurrent scans.
// Manual scans have their own lock: pressing "scan now" must not wait for a
// long background scan of all pairs (≈ 7 min) to finish.
let convergenceScanRunning = false;
let convergenceManualRunning = false;

async function runConvergenceScan(bot: TelegramBot, ownerChatId: number, manual = false): Promise<ScanSummary> {
  const summary: ScanSummary = { checked: 0, sent: 0, lines: [] };
  if (!convergenceConfig.enabled && !manual) return summary;
  if (manual ? convergenceManualRunning : convergenceScanRunning) { console.log("[Convergence] previous scan still running — skipping"); summary.busy = true; return summary; }
  if (manual) convergenceManualRunning = true; else convergenceScanRunning = true;
  try { await runConvergenceScanInner(bot, ownerChatId, manual, summary); }
  finally { if (manual) convergenceManualRunning = false; else convergenceScanRunning = false; }
  return summary;
}

/**
 * For each selected pair: all 3 timeframes of the preset must point the same
 * way (technical agreement on each). Then the final decision on the highest TF
 * (AI plurality with AI on, technical decision with AI off, plus safety gates)
 * must agree before a signal is sent. A manual scan ignores the 1h cooldown.
 */
async function runConvergenceScanInner(bot: TelegramBot, ownerChatId: number, manual: boolean, summary: ScanSummary) {
  const pairsToScan = convergenceConfig.pairs.filter(p => PAIRS[p]);
  const useAI = convergenceConfig.useAI;
  console.log(`[Convergence] Scanning ${pairsToScan.length} pairs × ${CONVERGENCE_PRESETS[convergenceConfig.preset].label} (${useAI ? "AI" : "technical"})`);
  const t0 = Date.now();
  try {

  for (const pair of pairsToScan) {
    const coolKey = `conv:${pair}:${convergenceConfig.preset}`;
    const lastSent = convergenceCooldown.get(coolKey) || 0;
    if (!manual && Date.now() - lastSent < CONVERGENCE_COOLDOWN_MS) continue;
    const plabel = PAIRS[pair].label;

    try {
      const results: { tf: string; direction: "BUY"|"SELL"|"NEUTRAL"; pct: number; data: any }[] = [];

      const tfs = convergenceTfs();
      const topTf = tfs[tfs.length - 1];
      // The 3 timeframes in parallel, a short pause between pairs: with 2 s before
      // every fetch a full scan took ~3.5 min, so each pair was looked at only
      // every 3-4 one-minute candles and most grade-A moments were never seen.
      await new Promise(r => setTimeout(r, 400));
      const fetched = await Promise.all(tfs.map(({ cfg }) => fetchMarket(pair, cfg)));
      tfs.forEach(({ key, cfg }, i) => {
        const d = fetched[i];
        if ((d as any).poorData) throw new Error(`POOR_DATA ${cfg.interval} (${(d as any).dataSource})`);
        const cons = calcConvergenceConsensus(d.strategies);
        results.push({ tf: key, direction: cons.direction, pct: cons.pct, data: d });
      });

      summary.checked++;
      const dirs = results.map(r => r.direction);
      const icons = results.map(r => `${r.tf}${r.direction === "BUY" ? "🟢" : r.direction === "SELL" ? "🔴" : "🟡"}`).join(" ");
      const entryBars = results[0].data.candles as any[];
      const signalBarTime = Number(entryBars[entryBars.length - 1]?.time);
      if (Number.isFinite(signalBarTime) && convergenceSignalBars.get(coolKey) === signalBarTime) {
        summary.lines.push(`⏸️ ${plabel}: إشارة هذه الشمعة سبق إرسالها`);
        continue;
      }
      const allBuy  = dirs.every(d => d === "BUY");
      const allSell = dirs.every(d => d === "SELL");
      if (!allBuy && !allSell) {
        summary.lines.push(`➖ ${plabel}: لا تطابق (${icons})`);
        continue;
      }

      const convergenceDir: "BUY" | "SELL" = allBuy ? "BUY" : "SELL";
      const avgPct = Math.round(results.reduce((a, r) => a + r.pct, 0) / results.length);
      console.log(`[Convergence] 🎯 ${pair} MATCH ${convergenceDir} on ${tfs.map(t => t.key).join("/")} — deciding (${useAI ? "AI" : "technical"})...`);

      const lowTf = tfs[0];
      const entryData = results[0].data;
      const topData = results[2].data;
      const tfMin = TF_MINUTES[lowTf.key] ?? 1;
      const barAge = closedBarAgeMs(entryData, tfMin);
      if (barAge > tfMin * 120_000) {
        summary.lines.push(`⏱️ ${plabel}: آخر شمعة دخول قديمة (${Math.round(barAge / 60_000)} دقيقة) — تم التخطي`);
        continue;
      }
      const topTrend = topData.filters.find((f: any) => f.id === "trend_filter");
      if (topTrend && !(convergenceDir === "BUY" ? topTrend.allowsBuy : topTrend.allowsSell)) {
        summary.lines.push(`🧭 ${plabel}: إشارة ${convergenceDir === "BUY" ? "شراء" : "بيع"} عكس اتجاه ${topTf.key} — أُلغيت`);
        continue;
      }
      const lowRsiFilter = entryData.filters.find((f: any) => f.id === "rsi_filter");
      if (lowRsiFilter && !(convergenceDir === "BUY" ? lowRsiFilter.allowsBuy : lowRsiFilter.allowsSell)) {
        summary.lines.push(`📡 ${plabel}: زخم ${lowTf.key} ممتد عكس الدخول — أُلغيت`);
        continue;
      }
      const volatilityFilter = entryData.filters.find((f: any) => f.id === "volatility_filter");
      if (volatilityFilter && !volatilityFilter.passed) {
        summary.lines.push(`🌪️ ${plabel}: تقلب ${lowTf.key} مفرط — أُلغيت`);
        continue;
      }
      const opposingLevel = nearOpposingPivot(topData, convergenceDir);
      if (opposingLevel !== null) {
        summary.lines.push(`⛔ ${plabel}: ${convergenceDir === "BUY" ? "مقاومة" : "دعم"} قريب على ${topTf.key} (${(opposingLevel * 100).toFixed(0)}% من ATR) — أُلغيت`);
        continue;
      }
      // Binary entry is the first low-timeframe bar after the completed signal bar.
      (entryData as any).binary = { expiry: 0, tfMin };
      const [news, chart, htfBias] = await Promise.all([fetchEconomicNews(pair), renderPairChart(pair, lowTf.key, entryData), computeHtfBias(pair, topTf.key)]);
      (topData as any).htfBias = htfBias;
      (entryData as any).htfBias = htfBias;
      const aiResults: any[] = useAI
        ? await runAI(pair, `${lowTf.key} دخول ثنائي (تطابق ${tfs.map(t => t.key).join(" + ")})`, entryData, news, chart, htfBias)
        : [];
      const ai = aiConsensus(aiResults);
      const validAI = aiResults.filter((r: any) => r.signal === convergenceDir);
      const avgConf = ai.avgConf;

      // The final decision (AI plurality, or technical without AI) + safety
      // gates must agree with the 3-timeframe match.
      const rec = computeRecommendation(pair, entryData, aiResults, news);
      if (rec.dir !== convergenceDir) {
        summary.lines.push(`🎯 ${plabel}: تطابق ${convergenceDir === "BUY" ? "شراء" : "بيع"} (${icons}) لكن القرار النهائي ${rec.dir === "HOLD" ? "انتظار" : rec.dir === "BUY" ? "شراء" : "بيع"}${rec.blockers.length ? " — " + rec.blockers[0] : ""}`);
        continue;
      }
      // A numerical consensus score is not a realized win rate. Let each exact
      // preset/mode/expiry profile run in shadow until 30 closed outcomes prove
      // >=70%; if that live record later falls below 70%, signals are blocked.
      const convergenceProfile = `${convergenceConfig.preset}-${useAI ? "ai" : "tech"}:v1:${rec.expiry ?? 5}`;
      const gate = await import("../hayo/db.js").then(async db => {
        await db.ensureSignalJournalSchema();
        return db.getConvergenceGateStats(await ownerUserId(), convergenceProfile);
      }).catch(() => null);
      const closed = gate ? gate.wins + gate.losses : 0;
      const accuracy = closed ? gate!.wins / closed * 100 : 0;
      const qualified = !!gate && closed >= 30 && accuracy >= 70;
      if (!qualified) {
        await journalRecommendation(pair, lowTf.cfg.interval, rec, "tg-conv-shadow", convergenceProfile);
        if (Number.isFinite(signalBarTime)) convergenceSignalBars.set(coolKey, signalBarTime);
        const reason = !gate ? "تعذر التحقق من سجل النتائج" : closed < 30
          ? `العينة ${closed}/30` : `الدقة الحالية ${accuracy.toFixed(1)}%`;
        summary.lines.push(`🧪 ${plabel}: مرشح تطابق ${convergenceDir === "BUY" ? "شراء" : "بيع"} — لم يُرسل (${reason})`);
        continue;
      }
      summary.sent++;
      summary.lines.push(`🚨 ${plabel}: تطابق ${convergenceDir === "BUY" ? "🟢 شراء" : "🔴 بيع"} (${icons}) — سجل ${accuracy.toFixed(1)}% من ${closed} صفقة، أُرسلت إشارة`);

      const expiryMs = (rec.expiry ?? 5) * tfMin * 60_000;
      convergenceCooldown.set(coolKey, Date.now() - CONVERGENCE_COOLDOWN_MS + expiryMs);
      await journalRecommendation(pair, lowTf.cfg.interval, rec, "tg-conv-bin", convergenceProfile);
      const journalLine = await journalStatsLine("binary");

      const p = PAIRS[pair];
      const d15 = results[2].data;
      const filtersInfo = d15.filters.map((f: any) => `${f.passed?"✅":"⚠️"} ${f.emoji} ${f.name}`).join("\n");

      const tfDetailsArr = results.map(r => {
        const buys = r.data.strategies.filter((s: Sig) => s.signal === "BUY").length;
        const sells = r.data.strategies.filter((s: Sig) => s.signal === "SELL").length;
        return { tf: r.tf, direction: r.direction, pct: r.pct, buys, sells };
      });
      const tfDetails = tfDetailsArr.map(t =>
        `<code>${t.tf.padEnd(4)}</code> ${t.direction === "BUY" ? "🟢" : "🔴"} ${t.direction} <code>${t.pct}%</code> (${t.buys}🟢 ${t.sells}🔴)`
      ).join("\n");

      const aiDetailsArr = aiResults.map((r: any) => ({
        name: r.name || r.provider, icon: r.icon || "",
        signal: r.signal || "ERROR", confidence: r.confidence || 0,
        entry: r.entry || "", sl: r.sl || "", tp: r.tp || "",
        reasoning: r.reasoning || "",
      }));
      const aiDetails = aiResults.map((r: any) => {
        if (r.signal === "ERROR") return `${r.icon} <b>${r.name}</b>: ⚠️ غير متاح`;
        return [
          `${r.icon} <b>${r.name}</b>: ${r.signal === "BUY" ? "🟢 شراء" : r.signal === "SELL" ? "🔴 بيع" : "🟡 انتظار"} <code>${r.confidence}%</code>`,
          `   🎯 دخول <code>${escHtml(r.entry)}</code> | SL <code>${escHtml(r.sl)}</code> | TP <code>${escHtml(r.tp)}</code>`,
          ...(r.sawChart && r.chartReading ? [`   👁️ <i>${escHtml(r.chartReading.slice(0, 120))}</i>`] : []),
          `   💬 <i>${escHtml(r.reasoning.slice(0, 100))}${r.reasoning.length > 100 ? "…" : ""}</i>`,
        ].join("\n");
      }).join("\n");

      const highImpactNews = news.filter(e => e.impact === "High");

      const convSignal: ConvergenceSignal = {
        pair, flag: p.flag, direction: convergenceDir as "BUY"|"SELL",
        avgPct, aiConfidence: avgConf, aiModels: validAI.length, totalModels: aiResults.length,
        price: d15.fmt(d15.price), timestamp: new Date().toISOString(),
        tfDetails: tfDetailsArr, aiDetails: aiDetailsArr,
        newsWarnings: highImpactNews.map(e => `${e.currency} — ${e.title}`),
      };
      convergenceSignals.unshift(convSignal);
      if (convergenceSignals.length > MAX_CONVERGENCE_SIGNALS) convergenceSignals.length = MAX_CONVERGENCE_SIGNALS;

      const msg = [
        `🎯🎯🎯 <b>تطابق كامل!</b> 🎯🎯🎯`,
        ``,
        `${p.flag} <b>${p.label}</b> — ${convergenceDir === "BUY" ? "🟢 شراء قوية" : "🔴 بيع قوي"}`,
        priceLine(d15),
        ``,
        `<b>━━ 📊 تطابق 3 فريمات ━━</b>`,
        tfDetails,
        `📊 متوسط التوافق: <b>${avgPct}%</b>`,
        ``,
        `<b>━━ 📈 المؤشرات (${topTf.key}) ━━</b>`,
        `RSI <code>${d15.RSI.toFixed(1)}</code> ${d15.RSI < 30 ? "🔴 ذروة بيع" : d15.RSI > 70 ? "🟢 ذروة شراء" : "⚪"} | MACD ${d15.MACD.macd > d15.MACD.signal ? "✅ صاعد" : "❌ هابط"}`,
        `SMA20 ${d15.price > d15.SMA20 ? "✅" : "❌"} | SMA50 ${d15.price > d15.SMA50 ? "✅" : "❌"}${d15.SMA200 ? " | SMA200 " + (d15.price > d15.SMA200 ? "✅" : "❌") : ""}`,
        `BB ${d15.price < d15.BB.lower ? "↓ أسفل" : d15.price > d15.BB.upper ? "↑ أعلى" : "↔ داخل"} | ATR <code>${d15.fmt(d15.ATR)}</code>`,
        ``,
        `<b>━━ 🎯 الاستراتيجيات (${topTf.key}) ━━</b>`,
        ...d15.strategies.map((s: Sig) => `${s.emoji} ${s.name}: ${s.signal === "BUY" ? "🟢" : s.signal === "SELL" ? "🔴" : "🟡"} ${s.signal !== "NEUTRAL" ? `<code>${s.strength}%</code>` : ""}`),
        ``,
        `<b>━━ 🔍 الفلاتر ━━</b>`,
        filtersInfo,
        ...(highImpactNews.length > 0 ? [
          ``,
          `<b>━━ 📰 تحذير أخبار ━━</b>`,
          ...highImpactNews.map(e => `🔴 ${e.currency} — ${e.title}`),
          `<i>⚠️ احذر من التداول!</i>`,
        ] : []),
        ``,
        ...(useAI ? [
          `<b>━━ 🤖 نماذج AI (${ai.buys}🟢 ${ai.sells}🔴 ${ai.holds}🟡 من ${ai.answered}) ━━</b>`,
          aiDetails,
          ``,
        ] : []),
        `┌──────────────────────────────────┐`,
        `│  🎯 التطابق: ${convergenceDir === "BUY" ? "🟢 شراء" : "🔴 بيع"}${useAI ? `  ثقة AI: ${avgConf}%` : "  (فني)"}  │`,
        `│  3/3 فريمات متطابقة             │`,
        `└──────────────────────────────────┘`,
        ...buildRecommendation(pair, entryData, aiResults, news),
        journalLine,
        ``,
        `<i>⚠️ للأغراض التعليمية فقط — ليس توصية مالية</i>`,
      ].join("\n");

      await sendCompactSignal(bot, ownerChatId, {
        title: `🎯 تطابق ${tfs.map(t => t.key).join("+")}${useAI ? " + AI" : ""}`, pair, tf: lowTf.key, dir: convergenceDir,
        entry: rec.entry, fmt: entryData.fmt, strengthPct: rec.conf,
        strengthNote: rec.decision?.source === "calibrated" ? `(فوز مُقاس للنموذج، متوسط ${fmtR(rec.decision.expectancyR ?? 0)})` : aiResults.length ? "(اقتناع AI — ليست نسبة فوز)" : "(توافق الأدلة — ليست نسبة فوز)",
        at: typeof entryData.liveAt === "number" ? entryData.liveAt : Date.now(),
        binary: { candles: rec.expiry ?? 5, tfMin },
      }, msg, chart, `📸 ${p.label} | ${topTf.key} — الشارت الحي${useAI ? " الذي قرأته نماذج AI" : ""}`);
      if (Number.isFinite(signalBarTime)) convergenceSignalBars.set(coolKey, signalBarTime);

    } catch (err: any) {
      summary.lines.push(String(err?.message || "").startsWith("POOR_DATA")
        ? `⚠️ ${plabel}: بيانات منخفضة الجودة على ${String(err.message).split(" ")[1]} — تم التخطي`
        : `⚠️ ${plabel}: خطأ في البيانات`);
      console.error(`[Convergence] ${pair} error:`, err.message);
    }
  }
  } catch (outerErr: any) {
    console.error(`[Convergence] Fatal scan error:`, outerErr.message || outerErr);
  }
  // one line per scan: how long it took and every near-miss (grade B, blocked by a gate)
  const notable = summary.lines.filter(l => /^(⛔|🤖|⏸️)/.test(l) || /درجة B/.test(l));
  console.log(`[Convergence] scan done in ${((Date.now() - t0) / 1000).toFixed(0)}s — checked ${summary.checked}, sent ${summary.sent}${notable.length ? ` | ${notable.join(" | ").replace(/<[^>]+>/g, "")}` : ""}`);
}

/**
 * Weighted signal: the learned model reads trend / momentum / extension / POC
 * measures on 3 timeframes and outputs P(up after H bars). Signal only at
 * grade B (p≥0.56 / ≤0.44) or A (≥0.58 / ≤0.42) — the levels that were
 * profitable out-of-sample. AI (if on) can only VETO with a majority for the
 * opposite side; news/data gates still apply. Shared by the convergence
 * scanner and the auto-signals binary mode.
 */
async function weightedSignal(
  bot: TelegramBot, ownerChatId: number, pair: string, modelId: string,
  datas: any[], tfKeys: string[],
  opts: { useAI: boolean; summary: ScanSummary; title: string; expiryOverride?: number; icons?: string; origin?: "convergence" | "auto" },
): Promise<{ sent: boolean; expiryMs: number }> {
  const none = { sent: false, expiryMs: 0 };
  const p = PAIRS[pair];
  const label = `${p.label} ${tfKeys[0]}`;
  const summary = opts.summary;
  // Trained on FX + gold only — crypto, oil and indices behave differently.
  if (!WEIGHTED_ASSETS.has(pair)) {
    summary.lines.push(`➖ ${label}: ⚖️ نموذج الأوزان مدرَّب على العملات والذهب فقط — تم التخطي`);
    return none;
  }
  if (datas.some(d => d.poorData)) { summary.lines.push(`⚠️ ${label}: بيانات غير صالحة — تم التخطي`); return none; }
  const v = weightedVerdict(modelId, datas.map(d => d.candles));
  if (!v) { summary.lines.push(`⚠️ ${label}: شموع غير كافية لنموذج الأوزان`); return none; }
  const pTxt = `${(v.p * 100).toFixed(1)}%`;
  // 🪤 Liquidity trap (1-minute "fast" model only — consistent there in the
  // research, not on 5m): the reverse of a stretched Breaker-box entry candle,
  // sent when the weights model leans the same way (p ≥ TRAP_MIN_P).
  const trap = modelId === "fast" ? lastBarTrap(datas[0].candles) : null;
  const trapP = trap ? trapAgreement(v.p, trap.dir) : 0;
  // Minimum grade PER MODEL (fast → B, others → A; env can override) — the
  // recent-data backtest shows fast grade B is profitable OOS in both years and
  // ~10x more frequent, while scalp grade B is not consistent. Shared with /backtest.
  const modelGrade = minGradeFor(modelId);
  const trapMinP = TRAP_POLICY[modelGrade].minP;
  const decision = decideSignal(v, trap, modelGrade);
  if (!decision) {
    const trapNote = trap ? ` — 🪤 فخ ${trap.dir === "BUY" ? "شراء" : "بيع"} لكن موافقة النموذج ${(trapP * 100).toFixed(1)}% أقل من ${trapMinP * 100}%` : "";
    const why = v.grade !== "-" ? `درجة ${v.grade} (المطلوب ${modelGrade})` : "لا أفضلية كافية";
    summary.lines.push(`➖ ${label}: ⚖️ احتمال الصعود ${pTxt} — ${why}${trapNote}${opts.icons ? ` (${opts.icons})` : ""}`);
    return none;
  }
  const sigDir = decision.dir;
  const isTrap = decision.mode === "trap";
  // 1m weights signals: no BUY into a fresh 500-candle low (SELL into a fresh
  // high) that has no historical reversal line — measured better both years.
  if (modelId === "fast" && !isTrap && process.env.HAYO_EXTREME_FILTER !== "0") {
    const xc = freshExtremeNoLine(datas[0].candles, sigDir);
    if (xc.blocked) {
      summary.lines.push(`⛔ ${label}: ⚖️ ${sigDir === "BUY" ? "شراء عند قاع جديد" : "بيع عند قمة جديدة"} لآخر 500 شمعة بلا خط ارتداد تاريخي (${xc.touches} ارتداد) — أُلغيت`);
      return none;
    }
  }
  // Trend-alignment ("anti-knife") gate (fast model only). The owner's live
  // losses were counter-trend reversion in a collapse chart; OOS 2019 that bucket
  // (counter-trend in a strong 15m regime) wins ~47% while trend-aligned wins
  // ~59%. Reject a signal that fights the 15m trend when the 15m regime is
  // strongly directional. Env HAYO_TREND_GATE=off|regime|strict (default regime),
  // HAYO_TREND_ER sets the regime threshold (default 0.3).
  if (modelId === "fast" && !isTrap && datas.length >= 3) {
    const raw = (process.env.HAYO_TREND_GATE ?? "regime").trim().toLowerCase();
    const mode: TrendGateMode = raw === "0" || raw === "off" ? "off" : raw === "strict" ? "strict" : "regime";
    if (mode !== "off") {
      const closes15 = (datas[2].candles as any[]).map(c => c.close);
      const tg = trendMisaligned(closes15, sigDir, mode, Number(process.env.HAYO_TREND_ER ?? 0.3));
      if (tg.blocked) {
        summary.lines.push(`🧭 ${label}: ⚖️ ${sigDir === "BUY" ? "شراء" : "بيع"} عكس اتجاه 15m في نظام قوي (ER ${tg.er.toFixed(2)}) — أُلغيت (سكين ساقط)`);
        return none;
      }
    }
  }
  // Meta-labeling confidence gate (fast model only). A second-stage model scores
  // the signal from all layers (weights edge, trap, strategy consensus on
  // 1m/5m/15m, volatility regime, efficiency, momentum, session); only
  // high-confidence signals pass. Out-of-sample this lifts the win rate from
  // ~55% to ~64-66% (both directions of the 2018/2019 split). Env HAYO_META_MIN=0
  // disables it.
  if (modelId === "fast" && META_ENABLED && datas.length >= 3) {
    try {
      const conf = metaConfidence(metaFeatures({
        p: v.p, dir: sigDir, trapDir: trap?.dir ?? null,
        c1: datas[0].candles, c5: datas[1].candles, c15: datas[2].candles,
      }));
      if (conf < META_MIN_CONF) {
        summary.lines.push(`🧠 ${label}: ⚖️ ${sigDir === "BUY" ? "شراء" : "بيع"} لكن ثقة النموذج الثانوي ${(conf * 100).toFixed(0)}% < ${(META_MIN_CONF * 100).toFixed(0)}% — أُلغيت`);
        return none;
      }
      (opts as any).__metaConf = conf;
    } catch (err: any) { console.warn("[Meta] scoring failed:", err?.message); }
  }
  // claim synchronously (no await since the check) → atomic across concurrent scans
  const claimKey = `${pair}:${modelId}`;
  if (Date.now() < (weightedClaims.get(claimKey) ?? 0)) {
    summary.lines.push(`⏸️ ${label}: ⚖️ نفس الإشارة أُرسلت للتو من فحص آخر — تم التخطي`);
    return none;
  }
  weightedClaims.set(claimKey, Date.now() + 120_000);
  const release = () => { weightedClaims.delete(claimKey); return none; };
  const title = isTrap ? "🪤 فخ السيولة + أوزان" : opts.title;
  const lowData = datas[0];
  const topKey = tfKeys[tfKeys.length - 1];
  const [news, chart, htfBias] = await Promise.all([fetchEconomicNews(pair), renderPairChart(pair, tfKeys[0], lowData), computeHtfBias(pair, topKey)]);

  const danger = news.find(e => e.impact === "High" && e.minutesUntil !== null && Math.abs(e.minutesUntil) <= 15);
  if (danger) { summary.lines.push(`⛔ ${label}: ⚖️ ${sigDir === "BUY" ? "شراء" : "بيع"} لكن خبر عالي التأثير ${danger.currency} خلال 15 دقيقة`); return release(); }

  let aiResults: any[] = [];
  let ai = aiConsensus([]);
  if (opts.useAI) {
    aiResults = await runAI(pair, `${tfKeys[0]} (أوزان ${tfKeys.join(" + ")})`, lowData, news, chart, htfBias);
    ai = aiConsensus(aiResults);
    const opposite = sigDir === "BUY" ? "SELL" : "BUY";
    if (ai.answered >= MIN_AI_ANSWERS && ai.label === opposite) {
      summary.lines.push(`🤖 ${label}: ⚖️ ${sigDir === "BUY" ? "شراء" : "بيع"} (${pTxt}) لكن أغلبية AI ${opposite === "BUY" ? "شراء" : "بيع"} — تم الإلغاء`);
      return release();
    }
  }

  const tfMin = TF_MINUTES[tfKeys[0]] ?? 1;
  const candles = opts.expiryOverride && opts.expiryOverride > 0 ? opts.expiryOverride : v.horizon;
  weightedClaims.set(claimKey, Date.now() + candles * tfMin * 60_000);
  const entry = tradePrice(lowData);
  const at = typeof lowData.liveAt === "number" ? lowData.liveAt : Date.now();
  const rec: Recommendation = {
    dir: sigDir, conf: v.edgePct, entry, sl: NaN, tp: NaN, rr: NaN, levelsFrom: "",
    reasons: [], blockers: [], costPct: null, expiry: candles, expiryFrom: candles === v.horizon ? "model" : "fixed",
  };
  const lowBars = lowData.candles as Array<{ time?: number }>;
  const lastBarTime = lowBars?.length ? Number(lowBars[lowBars.length - 1].time) : NaN;
  const signalBarCloseAt = Number.isFinite(lastBarTime) ? lastBarTime * 1000 + tfMin * 60_000 : null;
  const entryDeadlineMs = signalBarCloseAt === null ? undefined : signalBarCloseAt + 12_000;
  if (entryDeadlineMs != null && Date.now() > entryDeadlineMs) {
    weightedClaims.set(claimKey, Date.now() + tfMin * 60_000);
    summary.lines.push(`⏱️ ${label}: انتهت نافذة افتتاح الشمعة التالية أثناء التحليل؛ لم تُرسل إشارة متأخرة`);
    return none;
  }
  let journaledExecution = false;
  const execution = await executeDerivSignal(
    { pair, dir: sigDir, minutes: candles * tfMin, origin: opts.origin ?? "auto", label: `${p.label} ${tfKeys[0]}`, entryDeadlineMs },
    async ex => {
      const actualRec = { ...rec, entry: ex.entrySpot ?? rec.entry, expiry: ex.minutes / tfMin };
      const lag = signalBarCloseAt === null ? "unknown" : Math.max(0, ex.purchaseTime * 1000 - signalBarCloseAt) / 1000;
      const id = await journalRecommendation(pair, TIMEFRAMES[tfKeys[0]].interval, actualRec, isTrap ? "tg-trap" : "tg-wgt", undefined,
        `deriv-contract:${ex.contractId};deriv-minutes:${ex.minutes};deriv-purchase:${ex.purchaseTime};deriv-stake:${ex.stake};deriv-payout:${ex.payout};deriv-entry-lag:${lag}`);
      journaledExecution = id !== null;
      return id;
    },
  ).catch(err => { console.warn("[Deriv] dispatch failed:", err?.message); return null; });
  if (entryDeadlineMs != null && Date.now() > entryDeadlineMs && !execution) {
    weightedClaims.set(claimKey, Date.now() + tfMin * 60_000);
    summary.lines.push(`⏱️ ${label}: تعذّر التنفيذ ضمن نافذة الشمعة التالية؛ أُسقطت الإشارة المتأخرة`);
    return none;
  }
  summary.sent++;
  summary.lines.push(isTrap
    ? `🚨 ${label}: 🪤 فخ سيولة ${sigDir === "BUY" ? "🟢 شراء" : "🔴 بيع"} + أوزان ${(trapP * 100).toFixed(1)}% — أُرسلت إشارة`
    : `🚨 ${label}: ⚖️ ${sigDir === "BUY" ? "🟢 شراء" : "🔴 بيع"} ${pTxt} (درجة ${v.grade}) — أُرسلت إشارة`);
  if (!journaledExecution) await journalRecommendation(pair, TIMEFRAMES[tfKeys[0]].interval, rec, isTrap ? "tg-trap" : "tg-wgt");
  const journalLine = await journalStatsLine(isTrap ? "trap" : "weights");

  const dirProb = Math.round((sigDir === "BUY" ? v.p : 1 - v.p) * 1000) / 10;
  const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}`;
  const drivers = v.top.map(t => `• <code>${t.tf}</code> ${t.reading} <i>(${t.label})</i> <code>${pct(t.contribution)}</code>`).join("\n");
  const tfLines = datas.map((d, i) => {
    const c = calcConsensus(d.strategies);
    return `<code>${tfKeys[i].padEnd(4)}</code> ${c.direction === "BUY" ? "🟢" : c.direction === "SELL" ? "🔴" : "🟡"} استراتيجيات ${c.direction === "NEUTRAL" ? "محايدة" : `${c.pct}%`}`;
  }).join("\n");
  const aiLine = opts.useAI
    ? (ai.answered ? `🤖 AI (${ai.answered} نماذج): ${ai.buys}🟢 ${ai.sells}🔴 ${ai.holds}🟡 — ${ai.answered >= MIN_AI_ANSWERS ? "لا اعتراض" : "استشاري فقط (أقل من نموذجين)"}` : "🤖 AI: لم يستجب أي نموذج — القرار لنموذج الأوزان")
    : "";
  const full = [
    `<b>${title} — التحليل الكامل</b>`,
    `${p.flag} <b>${p.label}</b> — ${sigDir === "BUY" ? "🟢 شراء (CALL)" : "🔴 بيع (PUT)"}${isTrap ? "" : ` | درجة <b>${v.grade}</b>`}`,
    priceLine(lowData),
    dataLine(lowData),
    ``,
    ...(trap ? [
      `<b>━━ 🪤 فخ السيولة ━━</b>`,
      `شمعة دخول صندوق Breaker ${trap.dir === "SELL" ? "صاعد" : "هابط"} (<code>${lowData.fmt(trap.boxBot)}</code>–<code>${lowData.fmt(trap.boxTop)}</code>، جودة ${trap.boxScore.toFixed(0)}) جاءت ممتدة جداً: Value Chart <b>${trap.vc.toFixed(1)}</b> (الحد ±8)`,
      `← هذه شمعة المتأخرين (سيولة)؛ الإشارة عكسها: <b>${trap.dir === "BUY" ? "شراء" : "بيع"}</b>. موافقة نموذج الأوزان: <b>${(trapP * 100).toFixed(1)}%</b>`,
      isTrap ? `📈 دقة "فخ + موافقة النموذج ≥ ${trapMinP * 100}%" في الاختبار: ${TRAP_POLICY[modelGrade].oos2018}% (2018) / <b>${TRAP_POLICY[modelGrade].oos2019}%</b> (2019) على 10 شموع` : (trap.dir === sigDir ? `✅ الفخ يؤكد إشارة الأوزان` : `⚠️ الفخ عكس إشارة الأوزان — القرار للأوزان`),
      ``,
    ] : []),
    `<b>━━ ⚖️ قرار النموذج ━━</b>`,
    `احتمال الصعود بعد ${v.horizon} شموع (${tfKeys[0]}): <b>${pTxt}</b>`,
    v.expectedWinRate !== null ? `📈 دقة هذه الدرجة في اختبار 2019 (بيانات لم يرها النموذج): <b>${v.expectedWinRate}%</b>` : "",
    `<b>أقوى العوامل:</b>`,
    drivers,
    ``,
    `<b>━━ 📊 الفريمات ━━</b>`,
    tfLines,
    htfBias ? `🧭 ${htfBias}` : "",
    aiLine,
    ``,
    ...binaryLines(lowData, rec, tfMin),
    journalLine,
    `<i>⚠️ للأغراض التعليمية فقط — ليس توصية مالية</i>`,
  ].filter(l => l !== "").join("\n");

  const metaConf = (opts as any).__metaConf as number | undefined;
  const metaNote = typeof metaConf === "number" ? ` — 🧠 ثقة ${(metaConf * 100).toFixed(0)}%` : "";
  await sendCompactSignal(bot, ownerChatId, {
    title, pair, tf: tfKeys[0], dir: sigDir, entry, fmt: lowData.fmt, at,
    strengthPct: dirProb,
    strengthNote: (isTrap ? `(فخ سيولة VC ${trap!.vc.toFixed(1)} — دقة الاختبار ${TRAP_POLICY[modelGrade].oos2019}%)` : `(درجة ${v.grade}${v.expectedWinRate !== null ? ` — دقة الاختبار ${v.expectedWinRate}%` : ""}${trap && trap.dir === sigDir ? " + 🪤 فخ" : ""})`) + metaNote,
    binary: { candles, tfMin },
  }, full, chart, `📸 ${p.label} | ${tfKeys[0]} — الشارت الحي`);
  console.log(`[Weights] ${isTrap ? "🪤 trap" : "⚖️"} ${pair} ${tfKeys[0]} ${sigDir} p=${v.p.toFixed(3)} grade ${v.grade} (${modelId})`);
  return { sent: true, expiryMs: candles * tfMin * 60_000 };
}

function restartConvergenceScanner(bot: TelegramBot, ownerChatId: number) {
  if (convergenceTimer) { clearInterval(convergenceTimer); convergenceTimer = null; }
  _triggerConvergenceScanRef = async () => { await runConvergenceScan(bot, ownerChatId, true); };
  if (!convergenceConfig.enabled) return;
  const ms = convergenceConfig.intervalMinutes * 60 * 1000;
  console.log(`[Convergence] Started — interval ${convergenceConfig.intervalMinutes}min, all ${Object.keys(PAIRS).length} pairs`);
  setTimeout(() => runConvergenceScan(bot, ownerChatId).catch(e => console.error("[Convergence] scan error:", e.message)), 3000);
  convergenceTimer = setInterval(() => runConvergenceScan(bot, ownerChatId).catch(e => console.error("[Convergence] scan error:", e.message)), ms);
}

// ─── Bot Initialization ───────────────────────────────────────────────
/**
 * Start the bot.
 * - webhookUrl supplied  → webhook mode (production): no polling, registers webhook with Telegram
 * - webhookUrl undefined → polling mode (dev / FORCE_BOT=true)
 * Returns the bot instance so callers can attach Express webhook route.
 */
/** One line on the live price source, for the settings panel. */
function liveFeedLine(): string {
  const st = liveFeedStatus();
  const fx = st.oanda === "streaming" ? "✅ OANDA بث مباشر (عملات، ذهب، فضة، US30، نفط)"
    : st.deriv === "streaming" ? "✅ Deriv بث مباشر مجاني (العملات، الذهب، الفضة)"
    : st.oanda === "unauthorized" ? "❌ OANDA رفض التوكن — تحقق من OANDA_API_TOKEN / OANDA_ACCOUNT_ID"
    : `⚠️ لا بث مباشر الآن (Deriv: ${st.deriv}) — السعر من مصادر مجانية متأخرة`;
  const cr = st.binance === "streaming" ? "✅ Binance مباشر (BTC، ETH)" : `⏳ Binance: ${st.binance}`;
  return `${fx}\n${cr}`;
}

export function startTelegramBot(webhookUrl?: string, tokenOverride?: string, botRole: "trading" | "bridge" = "bridge"): TelegramBot | undefined {
  startLiveFeed();
  void refreshCalibrations(true);
  const token = tokenOverride || BOT_TOKEN;
  if (!token)    { console.log("[TelegramBot] Bot token not set — disabled"); return; }
  if (!OWNER_ID) { console.log("[TelegramBot] TELEGRAM_OWNER_CHAT_ID not set — disabled"); return; }

  const useWebhook = !!webhookUrl;
  const botLabel = botRole === "trading" ? "[Bot1-Trading]" : "[Bot2-Bridge]";

  const bot = new TelegramBot(token, {
    polling: !useWebhook ? { interval: 3000, autoStart: true, params: { timeout: 10 } } : false,
  });

  if (!useWebhook) {
    fetch(`https://api.telegram.org/bot${token}/deleteWebhook?drop_pending_updates=true`, { method: "POST" })
      .then(r => r.json())
      .then((d: any) => console.log(`${botLabel} deleteWebhook:`, d.description || "ok"))
      .catch(() => {});
  }
  // Override polling error handler to include bot role in log
  (bot as any).on("polling_error", (err: any) => {
    const msg = err?.message || String(err);
    if (msg.includes("409 Conflict")) {
      console.warn(`${botLabel} 409 Conflict — another instance may be running with this token`);
    } else if (!msg.includes("EFATAL")) {
      console.warn(`${botLabel} Polling error:`, msg.slice(0, 120));
    }
  });
  const ownerChatId = parseInt(OWNER_ID, 10);
  const isOwner = (chatId: number) => chatId === ownerChatId;

  // Per-instance session state (each bot has its own, no cross-bot contamination)
  const sessions = new Map<number, Session>();
  function getSession(chatId: number): Session {
    if (!sessions.has(chatId)) sessions.set(chatId, {});
    return sessions.get(chatId)!;
  }
  const lastSignalTimeLocal = new Map<string, number>();

  // ── Safe send helper — falls back to plain text if Markdown parse fails ──
  function stripMd(text: string): string {
    // Remove Markdown formatting characters that Telegram can't parse
    return text.replace(/[*_`\[\]]/g, "");
  }

  async function safeSend(
    chatId: number,
    text: string,
    opts: TelegramBot.SendMessageOptions = {}
  ): Promise<void> {
    const truncated = text.substring(0, 4096);
    try {
      await bot.sendMessage(chatId, truncated, { parse_mode: "Markdown", ...opts });
    } catch (e: any) {
      if (e?.message?.includes("can't parse entities") || e?.response?.body?.description?.includes("can't parse entities")) {
        // Retry as plain text, stripping markdown symbols
        const plain = stripMd(truncated);
        await bot.sendMessage(chatId, plain, { ...opts, parse_mode: undefined });
      } else {
        throw e;
      }
    }
  }

  // ── Send menus ──────────────────────────────────────────────────
  async function sendPairsMenu(chatId: number, editing?: number) {
    const status = autoConfig.enabled
      ? `🤖 الإشارات التلقائية: <b>✅ مفعّلة</b>\n📋 ${autoConfig.pairs.join(", ")} | كل ${autoConfig.intervalMinutes} دقيقة\n`
      : `🤖 الإشارات التلقائية: <b>❌ معطّلة</b>\n`;
    const text = `🏦 <b>HAYO Trading Bot</b>\n\n${status}\nاختر الزوج الذي تريد تحليله:`;
    if (editing) {
      await bot.editMessageText(text, { chat_id:chatId, message_id:editing, parse_mode:"HTML", reply_markup:pairsKeyboard() });
    } else {
      await bot.sendMessage(chatId, text, { parse_mode:"HTML", reply_markup:pairsKeyboard() });
    }
  }

  async function sendTfMenu(chatId: number, editing?: number) {
    const session = getSession(chatId);
    const p = PAIRS[session.pair!];
    const text = `${p.flag} <b>${p.label}</b> — اختر الإطار الزمني:`;
    if (editing) {
      await bot.editMessageText(text, { chat_id:chatId, message_id:editing, parse_mode:"HTML", reply_markup:timeframesKeyboard() });
    } else {
      await bot.sendMessage(chatId, text, { parse_mode:"HTML", reply_markup:timeframesKeyboard() });
    }
  }

  async function sendAnalysisMenu(chatId: number, editing?: number) {
    const session = getSession(chatId);
    const p = PAIRS[session.pair!];
    const text = `${p.flag} <b>${p.label}</b> | <code>${session.tf}</code>\n\nاختر نوع التحليل:`;
    if (editing) {
      await bot.editMessageText(text, { chat_id:chatId, message_id:editing, parse_mode:"HTML", reply_markup:analysisTypeKeyboard() });
    } else {
      await bot.sendMessage(chatId, text, { parse_mode:"HTML", reply_markup:analysisTypeKeyboard() });
    }
  }

  async function sendAutoMenu(chatId: number, editing?: number) {
    persistAutoConfig(); // called after every settings change
    const text = [
      `⚙️ <b>إعدادات الإشارات التلقائية</b>`,
      ``,
      `الحالة: ${autoConfig.enabled ? "✅ <b>مفعّلة</b>" : "❌ <b>معطّلة</b>"}`,
      `التداول: ${autoConfig.binary ? `🎰 <b>خيارات ثنائية</b> — CALL/PUT، المدة: ${autoConfig.binaryExpiry ? `${autoConfig.binaryExpiry} شموع` : "تلقائية (يحددها التحليل)"}، بلا بوابة سبريد` : "📈 <b>فوركس</b> — دخول/وقف/هدف"}`,
      `النوع: ${autoConfig.useAI ? "🤖 <b>مع AI</b> — القرار = الأكثر توافقاً بين النماذج" : "⚡ <b>بدون AI</b> — قرار فني من الاستراتيجيات والفلاتر"}`,
      `الأزواج: <code>${autoConfig.pairs.length === Object.keys(PAIRS).length ? "جميع الأزواج (SCAN)" : autoConfig.pairs.join(", ")||"لا يوجد"}</code>`,
      `الإطارات: <code>${autoConfig.timeframes.join(", ")||"لا يوجد"}</code>`,
      `فترة الفحص: كل <code>${autoConfig.intervalMinutes}</code> دقيقة`,
      `الحد الأدنى للتوافق: <code>${autoConfig.minConsensus}%</code>`,
      ...(autoConfig.useAI ? [`ثقة AI الأدنى: <code>${autoConfig.minAIConfidence}%</code>`] : []),
      ``,
      `<i>عند ظهور إشارة شراء/بيع قوية تصلك رسالة تفصيلية تلقائياً.</i>`,
      `اضغط ✅ على خيار لتفعيله أو إلغائه:`,
    ].join("\n");
    if (editing) {
      await bot.editMessageText(text, { chat_id:chatId, message_id:editing, parse_mode:"HTML", reply_markup:autoMenuKeyboard() });
    } else {
      await bot.sendMessage(chatId, text, { parse_mode:"HTML", reply_markup:autoMenuKeyboard() });
    }
  }

  // ── HAYO ULTIMATE FUSION settings (same inputs as the indicator's panel) ──
  /** chat → field waiting for a typed value (e.g. "rsi.1.len", "depth"). */
  const fusionInput = new Map<number, string>();
  const FUSION_LABELS: Record<string, string> = {
    len: "طول RSI (RsiLength)", half: "نصف الطول (HalfLength)", dev: "فترة الانحراف (DevPeriod)", k: "الانحرافات (Deviations)",
    depth: "عمق الاختراق (PenetrationDepth)", cooldown: "شموع التبريد (SameDirCooldown)",
    trendEma: "EMA الترند (TrendEMA)", slopeBars: "شموع الميل (TrendSlopeBars)", strongSlope: "الترند القوي ATR (StrongSlopeATR)",
    htfEma: "EMA الفريم الأعلى (HTFEMA)", srLookback: "شموع البحث (SRLookback)", srPivot: "قوة القمة/القاع (SRPivotStrength)",
    srZone: "مسافة القرب ATR (SRZoneATR)", srBreak: "الكسر القوي ATR (SRBreakATR)",
  };
  const fusionFieldKey = (field: string) => field.match(/^rsi\.[1-5]\.(len|half|dev|k)$/)?.[1] ?? field;
  const fusionFieldValue = (field: string): number => {
    const m = field.match(/^rsi\.([1-5])\.(len|half|dev|k)$/);
    return m ? (autoConfig.fusion.rsi[Number(m[1]) - 1] as any)[m[2]] : (autoConfig.fusion as any)[field];
  };
  /** Apply a typed value; returns an error message or null. */
  function setFusionField(field: string, raw: string): string | null {
    const key = fusionFieldKey(field), lim = FUSION_LIMITS[key];
    if (!lim) return "إعداد غير معروف";
    const v = Number(raw.replace(",", ".").trim());
    if (!isFinite(v) || v < lim[0] || v > lim[1]) return `القيمة يجب أن تكون رقماً بين ${lim[0]} و ${lim[1]}`;
    const f: any = { ...autoConfig.fusion, rsi: autoConfig.fusion.rsi.map(r => ({ ...r })) };
    const m = field.match(/^rsi\.([1-5])\./);
    if (m) f.rsi[Number(m[1]) - 1][key] = lim[2] ? Math.round(v) : v; else f[key] = lim[2] ? Math.round(v) : v;
    autoConfig.fusion = normalizeFusion(f);
    persistAutoConfig();
    return null;
  }
  function fusionKeyboard(): TelegramBot.InlineKeyboardMarkup {
    const f = autoConfig.fusion, mark = (on: boolean) => (on ? "✅ " : "");
    const val = (field: string, label: string) => ({ text: `${label}: ${fusionFieldValue(field)}`, callback_data: `fus:set:${field}` });
    return { inline_keyboard: [
      [{ text: "━━ وقت إرسال الإشارة ━━", callback_data: "auto:noop" }],
      [{ text: `${mark(autoConfig.fusionAlertDot)}لحظة ظهور النقطة`, callback_data: "fus:alert:dot" },
       { text: `${mark(!autoConfig.fusionAlertDot)}قبل إغلاق الشمعة`, callback_data: "fus:alert:close" }],
      [{ text: "━━ إعدادات RSI ━━", callback_data: "auto:noop" }],
      [1, 2, 3, 4, 5].map(n => ({ text: `RSI ${n}`, callback_data: `fus:rsi:${n}` })),
      [{ text: "━━ إعدادات الإشارات ━━", callback_data: "auto:noop" }],
      [{ text: `${mark(f.signalMode === 1)}لمس أول`, callback_data: "fus:sig:1" },
       { text: `${mark(f.signalMode === 2)}اختراق`, callback_data: "fus:sig:2" },
       { text: `${mark(f.signalMode === 3)}اختراق عميق`, callback_data: "fus:sig:3" }],
      [val("depth", "عمق الاختراق"), { text: f.requireAll ? "✅ الخمسة معاً" : "أي واحد من الخمسة", callback_data: "fus:all" }],
      [{ text: `${mark(f.seqMode === 0)}تناوب`, callback_data: "fus:seq:0" },
       { text: `${mark(f.seqMode === 1)}بلا تسلسل`, callback_data: "fus:seq:1" },
       { text: `${mark(f.seqMode === 2)}حل وسط`, callback_data: "fus:seq:2" }],
      [val("cooldown", "شموع التبريد")],
      [{ text: "━━ فلتر الترند الذكي ━━", callback_data: "auto:noop" }],
      [{ text: `${mark(f.trendGate === 0)}إيقاف`, callback_data: "fus:tg:0" },
       { text: `${mark(f.trendGate === 1)}منع عكس القوي`, callback_data: "fus:tg:1" },
       { text: `${mark(f.trendGate === 2)}مع الترند`, callback_data: "fus:tg:2" }],
      [val("trendEma", "EMA"), val("slopeBars", "شموع الميل"), val("strongSlope", "قوي ATR")],
      [{ text: `${f.useHtf ? "✅" : "⬜"} تأكيد الفريم الأعلى`, callback_data: "fus:htf" }, val("htfEma", "EMA الأعلى")],
      [{ text: "━━ فلتر الدعم والمقاومة ━━", callback_data: "auto:noop" }],
      [{ text: `${mark(f.srGate === 0)}إيقاف`, callback_data: "fus:sr:0" },
       { text: `${mark(f.srGate === 1)}حماية`, callback_data: "fus:sr:1" },
       { text: `${mark(f.srGate === 2)}صارم`, callback_data: "fus:sr:2" }],
      [val("srLookback", "شموع البحث"), val("srPivot", "قوة القمة")],
      [val("srZone", "القرب ATR"), val("srBreak", "الكسر ATR")],
      [{ text: "↩️ الإعدادات الافتراضية", callback_data: "fus:reset" }, { text: "🔙 رجوع", callback_data: "auto:menu" }],
    ] };
  }
  async function sendFusionMenu(chatId: number, editing?: number, rsiN?: number) {
    const f = autoConfig.fusion;
    const sig = f.signalMode === 1 ? "لمس أول" : f.signalMode === 2 ? "اختراق" : `اختراق عميق (${f.depth})`;
    const seq = f.seqMode === 0 ? "تناوب" : f.seqMode === 1 ? "بلا تسلسل" : `حل وسط (${f.cooldown} شموع)`;
    const tg = f.trendGate === 0 ? "إيقاف" : f.trendGate === 1 ? "منع الإشارة عكس ترند قوي" : "مع الترند فقط";
    const sr = f.srGate === 0 ? "إيقاف" : f.srGate === 1 ? "حماية" : "صارم";
    const text = rsiN ? [
      `⚙️ <b>HAYO ULTIMATE FUSION — إعدادات RSI ${rsiN}</b>`,
      ``, `اضغط على أي قيمة لتعديلها.`,
    ].join("\n") : [
      `⚙️ <b>HAYO ULTIMATE FUSION — الإعدادات</b>`,
      ``,
      `<b>===== RSI (الطول / النصف / الانحراف / المعامل) =====</b>`,
      ...f.rsi.map((r, i) => `RSI ${i + 1}: <code>${r.len} / ${r.half} / ${r.dev} / ${r.k}</code>`),
      `<b>===== الإشارات =====</b>`,
      `النمط: ${sig} | ${f.requireAll ? "الخمسة معاً" : "أي واحد"} | التسلسل: ${seq}`,
      `<b>===== فلتر الترند =====</b>`,
      `${tg} | EMA ${f.trendEma} | ميل ${f.slopeBars} شموع | قوي ≥ ${f.strongSlope} ATR | الفريم الأعلى: ${f.useHtf ? `✅ EMA ${f.htfEma}` : "❌"}`,
      `<b>===== الدعم والمقاومة =====</b>`,
      `${sr} | بحث ${f.srLookback} | قوة ${f.srPivot} | قرب ${f.srZone} ATR | كسر ${f.srBreak} ATR`,
      `<b>===== وقت الإرسال =====</b>`,
      autoConfig.fusionAlertDot ? `⚡ لحظة ظهور النقطة (فحص كل ${liveFeedActive() ? "ثانيتين" : "10 ثوانٍ"})` : `⏳ قبل إغلاق الشمعة بـ 8 ثوانٍ`,
      `<b>===== مصدر السعر =====</b>`,
      liveFeedLine(),
      ``,
      `<i>اضغط على أي إعداد لتعديله — يُحفظ ويُطبَّق فوراً على الإشارات التلقائية.</i>`,
    ].join("\n");
    const kb: TelegramBot.InlineKeyboardMarkup = rsiN ? { inline_keyboard: [
      [{ text: `${FUSION_LABELS.len}: ${f.rsi[rsiN - 1].len}`, callback_data: `fus:set:rsi.${rsiN}.len` }],
      [{ text: `${FUSION_LABELS.half}: ${f.rsi[rsiN - 1].half}`, callback_data: `fus:set:rsi.${rsiN}.half` }],
      [{ text: `${FUSION_LABELS.dev}: ${f.rsi[rsiN - 1].dev}`, callback_data: `fus:set:rsi.${rsiN}.dev` }],
      [{ text: `${FUSION_LABELS.k}: ${f.rsi[rsiN - 1].k}`, callback_data: `fus:set:rsi.${rsiN}.k` }],
      [{ text: "🔙 رجوع", callback_data: "fus:menu" }],
    ] } : fusionKeyboard();
    try {
      if (editing) await bot.editMessageText(text, { chat_id: chatId, message_id: editing, parse_mode: "HTML", reply_markup: kb });
      else await bot.sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: kb });
    } catch (e: any) {
      if (!String(e?.message).includes("not modified")) await bot.sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: kb });
    }
  }

  // ── /start ─────────────────────────────────────────────────────
  // ═══════════════════════════════════════════════════════════════
  // HAYO Bridge Bot — Full Platform Control from Telegram
  // ═══════════════════════════════════════════════════════════════

  // Main Menu Keyboard
  function mainMenuKeyboard(): TelegramBot.InlineKeyboardMarkup {
    return {
      inline_keyboard: [
        [
          { text: "💬 دردشة AI", callback_data: "bridge:chat" },
          { text: "🤖 وكيل الكود", callback_data: "bridge:agent" },
        ],
        [
          { text: "📱 منشئ تطبيقات", callback_data: "bridge:appbuilder" },
          { text: "🔬 هندسة عكسية", callback_data: "bridge:reverse" },
        ],
        [
          { text: "📄 أعمال مكتبية", callback_data: "bridge:office" },
          { text: "📊 دراسات", callback_data: "bridge:studies" },
        ],
        [
          { text: "🪄 مصنع برومبت", callback_data: "bridge:prompt" },
          { text: "🗺️ خرائط ذهنية", callback_data: "bridge:mindmap" },
        ],
        [
          { text: "⚙️ EA Factory", callback_data: "bridge:ea" },
          { text: "🎨 توليد صور", callback_data: "bridge:image" },
        ],
        [
          { text: "📈 تحليل أسواق", callback_data: "pair_menu" },
          { text: "🔍 OSINT", callback_data: "bridge:osint" },
        ],
        [
          { text: "🚀 منفّذ ذكي (صيانة)", callback_data: "bridge:executive" },
        ],
        [
          { text: `📡 إشارات تلقائية ${autoConfig.enabled ? "✅" : "❌"}`, callback_data: "auto:menu" },
          { text: `🎯 التطابق ${convergenceConfig.enabled ? "✅" : "❌"}`, callback_data: "conv:menu" },
        ],
      ],
    };
  }

  // Session extended for bridge
  interface BridgeSession {
    mode?: "chat" | "agent" | "appbuilder" | "office" | "studies" | "prompt" | "image" | "ea" | "maintenance" | "executive" | "osint" | "mindmap" | "reverse";
    subStep?: string;
    data?: Record<string, any>;
  }
  const bridgeSessions = new Map<number, BridgeSession>();
  function getBridgeSession(chatId: number): BridgeSession {
    if (!bridgeSessions.has(chatId)) bridgeSessions.set(chatId, {});
    return bridgeSessions.get(chatId)!;
  }

  bot.onText(/\/start/, async (msg) => {
    try {
      if (!isOwner(msg.chat.id)) return;
      sessions.set(msg.chat.id, {});
      bridgeSessions.set(msg.chat.id, {});
      if (botRole === "trading") {
        await bot.sendMessage(msg.chat.id,
          `📈 *HAYO Trading Bot*\n\n` +
          `بوت إشارات التداول الذكي 🤖\n\n` +
          `الأوامر المتاحة:\n` +
          `• /scan — تحليل سوق فوري\n` +
          `• /auto — إعدادات الإشارات التلقائية\n` +
          `• /signals — آخر الإشارات\n` +
          `• /backtest — اختبار الإشارات على آخر 14 يوماً (مثال: /backtest 30 EURUSD)\n` +
          `• /ea — ربط MT4 وتنفيذ صفقات الفوركس تلقائياً\n` +
          `• /deriv — تنفيذ إشارات التطابق تلقائياً على Deriv\n\n` +
          `اختر زوجاً للتحليل:`,
          { parse_mode: "Markdown", reply_markup: pairsKeyboard() }
        );
      } else {
        await bot.sendMessage(msg.chat.id,
          `🚀 *HAYO AI Bridge Bot*\n\n` +
          `مرحباً بك يا مالك المنصة 👑\n` +
          `تحكم بكامل منصة HAYO AI من هنا:\n\n` +
          `اختر القسم المطلوب:`,
          { parse_mode: "Markdown", reply_markup: mainMenuKeyboard() }
        );
      }
    } catch (e: any) { console.warn("[TelegramBot] /start error:", e?.message); }
  });

  // /ea — MT4 bridge (Expert Advisor) status, token and on/off
  bot.onText(/^\/ea\b/, async (msg) => {
    try {
      if (!isOwner(msg.chat.id)) return;
      const { text, kb } = await eaPanel();
      await sendHtmlSafe(bot, msg.chat.id, text, { reply_markup: kb });
    } catch (e: any) { console.warn("[TelegramBot] /ea error:", e?.message); }
  });

  // /grade [A|B] — accuracy vs frequency for the 1m "fast" convergence model.
  // A: ~56.3% OOS, fewer signals.  B: ~54.7% OOS, ~10x more signals.
  bot.onText(/^\/grade\b(.*)$/, async (msg, match) => {
    try {
      if (!isOwner(msg.chat.id)) return;
      const arg = (match?.[1] ?? "").trim().toUpperCase();
      if (arg === "A" || arg === "B") {
        setFastGradeOverride(arg as MinGrade);
        await saveBotSetting("minGradeFast", arg);
      }
      const cur = minGradeFor("fast");
      await sendHtmlSafe(bot, msg.chat.id, [
        `<b>🎚️ درجة إشارات التطابق (فريم 1د)</b>`,
        `الحالية: <b>${cur}</b>`,
        ``,
        `<b>A</b> — دقة أعلى ≈ 56.3% (اختبار سنتين)، إشارات أقل`,
        `<b>B</b> — إشارات أكثر بكثير، دقة ≈ 54.7%`,
        ``,
        `للتبديل: <code>/grade A</code> أو <code>/grade B</code>`,
      ].join("\n"));
    } catch (e: any) { console.warn("[TelegramBot] /grade error:", e?.message); }
  });
  // restore the saved grade override on startup
  loadBotSetting<string>("minGradeFast").then(v => { if (v === "A" || v === "B") setFastGradeOverride(v as MinGrade); }).catch(() => {});
  // ── Daily momentum signals for METALS (the one edge the lab found) ──────
  // Gold/silver only; fires once when the daily trend flips (every few weeks),
  // never intraday. The lab is the track record — this is a notification.
  const momSignaledDay = new Map<string, number>();
  const checkMomentumSignals = async () => {
    for (const asset of MOMENTUM_ASSETS) {
      try {
        const d = await fetchMarket(asset, TIMEFRAMES["1d"]);
        const cs: any[] = Array.isArray((d as any).candlesLong) ? (d as any).candlesLong : Array.isArray((d as any).candles) ? (d as any).candles : [];
        const bars = cs.map((c: any) => ({ t: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close })).filter((b: any) => isFinite(b.t) && isFinite(b.close));
        const sig = momentumSignal(bars);
        if (!sig || !sig.freshEntry) continue;
        if (momSignaledDay.get(asset) === sig.dayT) continue;      // one signal per daily flip
        momSignaledDay.set(asset, sig.dayT);
        const isBuy = sig.dir === 1;
        await sendHtmlSafe(bot, ownerChatId, [
          `📈 <b>إشارة زخم يومي — ${PAIRS[asset].label}</b>`,
          isBuy ? `🟢 <b>شراء</b> (انقلب الاتجاه اليومي للصعود)` : `🔴 <b>بيع</b> (انقلب الاتجاه اليومي للهبوط)`,
          `💵 الدخول ~ <code>${d.fmt(sig.entry)}</code> | 🛑 وقف متحرك 3 ATR عند <code>${d.fmt(sig.stop)}</code>`,
          `🚪 الخروج: إغلاق يومي يكسر متوسط 100 يوم، أو الوقف المتحرك`,
          `🧪 <i>مُقاس: الزخم على المعادن +0.54R لكل صفقة على 3 سنوات (واعد، غير مُثبت قاطعاً بعد) — خاطر بـ 0.25–0.5% فقط</i>`,
          `⏳ <i>صفقة متعددة الأسابيع، ليست سكالب — لا تغلقها عند أول تراجع صغير.</i>`,
          `<i>⚠️ للأغراض التعليمية فقط.</i>`,
        ].join("\n"));
        console.log(`[Momentum] signal ${asset} ${sig.dir === 1 ? "BUY" : "SELL"} @ ${sig.entry}`);
      } catch (e: any) { console.warn(`[Momentum] ${asset}:`, e?.message); }
    }
  };
  bot.onText(/^\/metals\b/, async (msg) => {
    if (!isOwner(msg.chat.id)) return;
    const lines = ["📈 <b>حالة الزخم اليومي — المعادن</b>"];
    for (const asset of MOMENTUM_ASSETS) {
      try {
        const d = await fetchMarket(asset, TIMEFRAMES["1d"]);
        const cs: any[] = Array.isArray((d as any).candlesLong) ? (d as any).candlesLong : (d as any).candles ?? [];
        const bars = cs.map((c: any) => ({ t: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close })).filter((b: any) => isFinite(b.t) && isFinite(b.close));
        const sig = momentumSignal(bars);
        if (!sig) { lines.push(`• ${PAIRS[asset].label}: بيانات غير كافية`); continue; }
        lines.push(`• <b>${PAIRS[asset].label}</b>: ${sig.dir === 1 ? "🟢 اتجاه صاعد (شراء)" : sig.dir === -1 ? "🔴 اتجاه هابط (بيع)" : "⚪ لا اتجاه — خارج السوق"}${sig.dir ? ` | وقف 3 ATR عند <code>${d.fmt(sig.stop)}</code>` : ""}`);
      } catch { lines.push(`• ${PAIRS[asset].label}: تعذّر جلب البيانات`); }
    }
    lines.push(`<i>الزخم يفتح صفقة قليلة متعددة الأسابيع. مُقاس +0.54R/صفقة على المعادن (واعد).</i>`);
    try { await bot.sendMessage(msg.chat.id, lines.join("\n"), { parse_mode: "HTML" }); } catch {}
  });
  if (botRole === "trading") {
    setTimeout(() => { checkMomentumSignals().catch(() => {}); }, 90_000);        // once shortly after start
    setInterval(() => { checkMomentumSignals().catch(() => {}); }, 6 * 3600_000);  // and every 6h (a daily bar closes once/day)
  }
  if (botRole === "trading") setEaNotifier(text => { sendHtmlSafe(bot, ownerChatId, text).catch(() => {}); });
  if (botRole === "trading") setDerivNotifier(text => { sendHtmlSafe(bot, ownerChatId, text).catch(() => {}); });
  // SUPER SIGNALS → Telegram: push each new super signal from the mobile bot to the owner chat.
  if (botRole === "trading") {
    setSuperSink(({ text }) => sendHtmlSafe(bot,ownerChatId,text));
    bot.onText(/^\/super_market\s+(all|live|otc)\s*$/,async(msg,match)=>{
      if(!isOwner(msg.chat.id)||!match)return;
      try {
        await setTelegramMarket(match[1] as "all"|"live"|"otc");
        await sendHtmlSafe(bot,ownerChatId,"سوق تنبيهات SUPER · "+match[1]);
      } catch {console.warn("[SUPER] market update or acknowledgement failed")}
    });
  }

  // /deriv [token | stake N | real on|off] — Deriv auto-execution of binary signals
  bot.onText(/^\/deriv\b(.*)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    try {
      if (!isOwner(chatId)) return;
      const arg = (match?.[1] ?? "").trim();
      if (/^stake\s+\d+(\.\d+)?$/i.test(arg)) {
        const v = Math.min(10000, Math.max(0.35, Number(arg.split(/\s+/)[1])));
        await updateDerivSettings({ stake: v });
      } else if (/^appid\s+[A-Za-z0-9_-]{1,40}$/i.test(arg)) {
        await updateDerivSettings({ appId: arg.split(/\s+/)[1] });
      } else if (/^real\s+(on|off)$/i.test(arg)) {
        await updateDerivSettings({ allowReal: /on$/i.test(arg) });
      } else if (/^[A-Za-z0-9_-]{10,200}$/.test(arg)) {
        await setDerivToken(arg);
        // do not leave the API token in the chat history
        try { await bot.deleteMessage(chatId, msg.message_id); } catch { /* ignore */ }
        await sendHtmlSafe(bot, chatId, "🔑 تم حفظ توكن Deriv (مشفّراً) وحذف رسالتك التي تحتويه.");
      } else if (arg) {
        await sendHtmlSafe(bot, chatId, "❓ الاستخدام: <code>/deriv</code> · <code>/deriv التوكن</code> · <code>/deriv appid الرقم</code> · <code>/deriv stake 10</code> · <code>/deriv real on</code>");
        return;
      }
      const { text, kb } = await derivPanel();
      await sendHtmlSafe(bot, chatId, text, { reply_markup: kb });
    } catch (e: any) { console.warn("[TelegramBot] /deriv error:", e?.message); }
  });

  bot.onText(/\/menu/, async (msg) => {
    try {
      if (!isOwner(msg.chat.id)) return;
      bridgeSessions.set(msg.chat.id, {});
      if (botRole === "trading") {
        await bot.sendMessage(msg.chat.id, "📈 *اختر زوجاً للتحليل:*", { parse_mode: "Markdown", reply_markup: pairsKeyboard() });
      } else {
        await bot.sendMessage(msg.chat.id, "🏠 *القائمة الرئيسية*\n\nاختر القسم:", { parse_mode: "Markdown", reply_markup: mainMenuKeyboard() });
      }
    } catch (e: any) { console.warn("[TelegramBot] /menu error:", e?.message); }
  });

  // /backtest [days] [fast|scalp] [Hn] [PAIR ...] — optionally compare another expiry
  bot.onText(/^\/backtest\b(.*)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    if (backtestRunning) { try { await bot.sendMessage(chatId, "⏳ اختبار آخر قيد التشغيل — انتظر انتهاءه."); } catch {} return; }
    backtestRunning = true;
    try {
      const args = (match?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
      let days = 14, modelId = "fast", expiryOverride: number | undefined;
      const pairCodes: string[] = [];
      for (const a of args) {
        if (/^\d+$/.test(a)) days = Math.max(1, Math.min(60, Number(a)));
        else if (/^(fast|scalp)$/i.test(a)) modelId = a.toLowerCase();
        else if (/^h\d+$/i.test(a)) expiryOverride = Math.max(1, Math.min(30, Number(a.slice(1))));
        else { const c = a.toUpperCase().replace("/", ""); if (WEIGHTED_ASSETS.has(c)) pairCodes.push(c); }
      }
      const codes = pairCodes.length ? pairCodes : [...WEIGHTED_ASSETS];
      const pairs = codes.map(code => ({ code, symbol: PAIRS[code].tdSymbol }));
      const head = `🧪 اختبار آخر ${days} يوماً — نموذج ${modelId}${expiryOverride ? ` — مدة ${expiryOverride} شموع` : ""} — ${pairs.length} زوج`;
      const status = await bot.sendMessage(chatId, `${head}\n⏳ تحميل البيانات التاريخية من Dukascopy…`);
      let lastEdit = 0;
      const results = await runRecentBacktest({
        pairs, modelId, days, expiryOverride, minGrades: WEIGHTS_MIN_GRADE === "A" ? ["A", "B"] : ["B", "A"],
        onProgress: async (done, total, pair) => {
          if (Date.now() - lastEdit < 4000) return;
          lastEdit = Date.now();
          try { await bot.editMessageText(`${head}\n⏳ ${done}/${total} — ${PAIRS[pair]?.label ?? pair}…`, { chat_id: chatId, message_id: status.message_id }); } catch {}
        },
      });
      console.log(`[Backtest] ${modelId} ${days}d: ` + results.map(r => `${r.minGrade} n=${r.total.n} win=${winRate(r.total)?.toFixed(1)}%`).join(" | "));
      await deliverLong(bot, chatId, backtestReport(results), { editMessageId: status.message_id });
    } catch (e: any) {
      console.warn("[Backtest] error:", e?.message);
      try { await bot.sendMessage(chatId, `❌ فشل الاختبار: ${e?.message ?? e}`); } catch {}
    } finally { backtestRunning = false; }
  });

  // /calibrate_tech TF [SL-TP] — fit the pooled FOREX evidence model (stop/target
  // in ATR, after spread) on all FX/metal pairs and activate it ONLY if it passes
  // the out-of-sample gate (tech-calib.ts).
  bot.onText(/^\/calibrate_tech\b(.*)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    const args = (match?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
    const tf = args.find(a => (CALIB_TFS as readonly string[]).includes(a.toLowerCase()))?.toLowerCase();
    const profile = args.find(a => CALIB_PROFILES.includes(a)) ?? CALIB_PROFILES[0];
    if (!tf) {
      try { await bot.sendMessage(chatId, [
        `🎯 <b>معايرة نموذج الأدلة — فوركس</b>`,
        `<code>/calibrate_tech 1h</code> أو <code>/calibrate_tech 15m 1-2</code>`,
        `الفريم: ${CALIB_TFS.join(" ")}`,
        `الوقف-الهدف بوحدات ATR: ${FX_PROFILES.map(p => `<code>${p.id}</code>`).join(" ")} (الافتراضي ${CALIB_PROFILES[0]})`,
        `يُدرَّب على كل أزواج العملات والمعادن معاً، النتيجة بوحدات R بعد السبريد، ويُفعَّل فقط إذا كان الحد الأدنى لمتوسط العائد خارج العينة موجباً. يستغرق 2–8 دقائق.`,
        `<i>كل تشغيل يُحسب محاولة إضافية في تصحيح الاختبارات المتعددة — ابدأ بـ 1h و15m.</i>`,
      ].join("\n"), { parse_mode: "HTML" }); } catch {}
      return;
    }
    if (backtestRunning) { try { await bot.sendMessage(chatId, "⏳ اختبار آخر قيد التشغيل — انتظر انتهاءه أو /backtest_stop."); } catch {} return; }
    backtestRunning = true; techBacktestStop = false;
    const started = Date.now();
    try {
      const head = `🎯 معايرة فوركس ${tf} — وقف/هدف ${profile} ATR`;
      const status = await bot.sendMessage(chatId, `${head}\n⏳ بدء…`);
      const pairs = [...WEIGHTED_ASSETS].map(code => ({ code, symbol: PAIRS[code].tdSymbol }));
      const c = await runCalibration({
        tf, profile, pairs,
        shouldStop: () => techBacktestStop || Date.now() - started > 15 * 60_000,
        onProgress: async (m) => { try { await bot.editMessageText(`${head}\n${m}`, { chat_id: chatId, message_id: status.message_id }); } catch {} },
      });
      console.log(`[Calib] ${tf} ${profile}: active=${c.active} n=${c.oos.trades} meanR=${c.oos.meanR.toFixed(3)} loRc=${c.oos.loRc.toFixed(3)} p=${c.oos.randomP}`);
      await deliverLong(bot, chatId, calibReport(c), { editMessageId: status.message_id });
    } catch (e: any) {
      console.warn("[Calib] error:", e?.message);
      try { await bot.sendMessage(chatId, `❌ فشلت المعايرة: ${e?.message ?? e}`); } catch {}
    } finally { backtestRunning = false; techBacktestStop = false; }
  });
  // /momentum — the daily time-series momentum lab (momentum-lab.ts): one
  // pre-registered rule, the most-documented market edge; metals + FX.
  bot.onText(/^\/momentum\b/, async (msg) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    if (backtestRunning) { try { await bot.sendMessage(chatId, "⏳ اختبار آخر قيد التشغيل — انتظر انتهاءه أو /backtest_stop."); } catch {} return; }
    backtestRunning = true; techBacktestStop = false;
    const started = Date.now();
    try {
      const status = await bot.sendMessage(chatId, "📈 مختبر الزخم اليومي\n⏳ بدء…");
      const pairs = [...WEIGHTED_ASSETS].map(code => ({ code, symbol: PAIRS[code].tdSymbol }));
      const run = await runMomentumLab({
        pairs,
        shouldStop: () => techBacktestStop || Date.now() - started > 20 * 60_000,
        onProgress: async (m) => { try { await bot.editMessageText(`📈 مختبر الزخم اليومي\n${m}`, { chat_id: chatId, message_id: status.message_id }); } catch {} },
      });
      console.log(`[Momentum] pooled meanR=${run.pooled.mean.toFixed(3)} proven=${run.pairs.filter(p => p.status === "proven").length}`);
      await deliverLong(bot, chatId, momentumReport(run), { editMessageId: status.message_id });
    } catch (e: any) {
      console.warn("[Momentum] error:", e?.message);
      try { await bot.sendMessage(chatId, `❌ فشل المختبر: ${e?.message ?? e}`); } catch {}
    } finally { backtestRunning = false; techBacktestStop = false; }
  });

  // /claude_edge [TF | gate off|on|proven] — the edge lab (claude-edge.ts)
  bot.onText(/^\/claude_edge\b(.*)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    const args = (match?.[1] ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (args[0] === "gate") {
      const m = args[1] === "off" ? "off" : args[1] === "proven" ? "proven-only" : "block-losing";
      await setEdgeGateMode(m);
      try { await bot.sendMessage(chatId, `🧪 حارس Claude Edge: <b>${m === "off" ? "مُعطّل" : m === "proven-only" ? "الخلايا المثبتة فقط" : "حجب الخلايا الخاسرة (افتراضي)"}</b>`, { parse_mode: "HTML" }); } catch {}
      return;
    }
    const tf = args.find(a => (EDGE_TFS as readonly string[]).includes(a));
    if (!tf) {
      await refreshEdge(true);
      const gate = await edgeGateMode();
      const lines = [
        `🧪 <b>Claude Edge — مختبر الأفضلية</b>`,
        `يعيد تشغيل محرك التحليل الاحترافي على التاريخ الحقيقي ويقيس كل زوج × فريم × تقييم، ثم يحجب الإشارات حيث خسر.`,
        `الحارس: <b>${gate === "off" ? "مُعطّل" : gate === "proven-only" ? "المثبتة فقط" : "حجب الخاسرة"}</b>`,
        ``,
      ];
      for (const t of EDGE_TFS) {
        const r = edgeRun(t);
        lines.push(r ? `• ${t}: ✅ ${r.cells.filter(c => c.status === "proven").length} | 🟡 ${r.cells.filter(c => c.status === "promising").length} | ⛔ ${r.cells.filter(c => c.status === "losing").length} — ${new Date(r.at).toISOString().slice(0, 10)}` : `• ${t}: لم يُشغَّل بعد`);
      }
      lines.push(``, `<code>/claude_edge 1h</code> تشغيل المختبر (5–20 دقيقة) | <code>/claude_edge 15m</code> | <code>/claude_edge 4h</code>`,
        `<code>/claude_edge gate on|proven|off</code> وضع الحارس`);
      try { await bot.sendMessage(chatId, lines.join("\n"), { parse_mode: "HTML" }); } catch {}
      return;
    }
    if (backtestRunning) { try { await bot.sendMessage(chatId, "⏳ اختبار آخر قيد التشغيل — انتظر انتهاءه أو /backtest_stop."); } catch {} return; }
    backtestRunning = true; techBacktestStop = false;
    const started = Date.now();
    try {
      const head = `🧪 Claude Edge — ${tf}`;
      const status = await bot.sendMessage(chatId, `${head}\n⏳ بدء…`);
      const pairs = [...WEIGHTED_ASSETS].map(code => ({ code, symbol: PAIRS[code].tdSymbol, decimals: PAIRS[code].decimals }));
      const run = await runClaudeEdge({
        tf, pairs,
        shouldStop: () => techBacktestStop || Date.now() - started > 40 * 60_000,
        onProgress: async (m) => { try { await bot.editMessageText(`${head}\n${m}`, { chat_id: chatId, message_id: status.message_id }); } catch {} },
      });
      console.log(`[ClaudeEdge] ${tf}: ${run.cells.length} cells, proven ${run.cells.filter(c => c.status === "proven").length}`);
      await deliverLong(bot, chatId, edgeReport(run), { editMessageId: status.message_id });
    } catch (e: any) {
      console.warn("[ClaudeEdge] error:", e?.message);
      try { await bot.sendMessage(chatId, `❌ فشل المختبر: ${e?.message ?? e}`); } catch {}
    } finally { backtestRunning = false; techBacktestStop = false; }
  });
  bot.onText(/^\/calib_status\b/, async (msg) => {
    if (!isOwner(msg.chat.id)) return;
    await refreshCalibrations(true);
    const lines = ["🎯 <b>حالة المعايرة (فوركس، بعد السبريد)</b>"];
    for (const tf of CALIB_TFS) for (const p of CALIB_PROFILES) {
      const c = storedCalibration(tf, p);
      if (c) lines.push(`${c.active ? "✅" : "⛔"} ${tf} ${p}: ${c.oos.trades} صفقة، متوسط ${fmtR(c.oos.meanR)} (أدنى ${fmtR(c.oos.loRc)})${c.active ? "" : ` — ${c.reasons[0] ?? ""}`}`);
    }
    if (lines.length === 1) lines.push("لا معايرة بعد — شغّل <code>/calibrate_tech 1h</code>");
    try { await bot.sendMessage(msg.chat.id, lines.join("\n"), { parse_mode: "HTML" }); } catch {}
  });

  // /backtest_tech PAIR TF [SL-TP] [days] [aNN] — replay the technical verdict, each
  // strategy and the evidence model on history as FOREX trades in R after spread
  // (owner only, one run at a time, /backtest_stop).
  bot.onText(/^\/backtest_stop\b/, async (msg) => {
    if (!isOwner(msg.chat.id)) return;
    techBacktestStop = true;
    try { await bot.sendMessage(msg.chat.id, backtestRunning ? "⏹ سيتوقف الاختبار ويرسل ما حسبه حتى الآن." : "لا يوجد اختبار قيد التشغيل."); } catch {}
  });
  bot.onText(/^\/backtest_tech\b(.*)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isOwner(chatId)) return;
    const args = (match?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
    let pair = "EURUSD", tf = "15m", profile = FX_PROFILES[0].id, days: number | undefined, minAgreement = autoConfig.minConsensus || 70;
    for (const a of args) {
      const c = a.toUpperCase().replace("/", "");
      if (PAIRS[c]) pair = c;
      else if (/^(1m|5m|15m|30m|1h|4h)$/i.test(a)) tf = a.toLowerCase();
      else if (FX_PROFILES.some(p => p.id === a)) profile = a;
      else if (/^a\d+$/i.test(a)) minAgreement = Math.max(50, Math.min(95, Number(a.slice(1))));
      else if (/^\d+$/.test(a)) days = Math.max(1, Math.min(1200, Number(a)));
    }
    if (!args.length) {
      try {
        await bot.sendMessage(chatId, [
          "🧪 <b>اختبار التحليل الفني على التاريخ — فوركس</b>",
          "<code>/backtest_tech EURUSD 1h 1.5-2.5 300</code>",
          `الزوج، الفريم (1m 5m 15m 30m 1h 4h)، الوقف-الهدف بوحدات ATR (${FX_PROFILES.map(p => p.id).join(" ")})، عدد الأيام (اختياري)، aNN حد التطابق.`,
          "النتيجة بوحدات R بعد السبريد (1R = المخاطرة).",
          `الأيام الافتراضية: ${Object.entries(TECH_DEFAULT_DAYS).map(([k, v]) => `${k}=${v}`).join("، ")}. يستغرق 1–5 دقائق.`,
        ].join("\n"), { parse_mode: "HTML" });
      } catch {}
      return;
    }
    if (backtestRunning) { try { await bot.sendMessage(chatId, "⏳ اختبار آخر قيد التشغيل — انتظر انتهاءه أو /backtest_stop."); } catch {} return; }
    backtestRunning = true; techBacktestStop = false;
    const started = Date.now();
    try {
      const head = `🧪 ${PAIRS[pair].label} ${tf} — وقف/هدف ${profile} ATR`;
      const status = await bot.sendMessage(chatId, `${head}\n⏳ بدء الاختبار…`);
      const res = await runTechBacktest({
        pair, symbol: PAIRS[pair].tdSymbol, tf, profile, days, minAgreement, market24x7: pair === "BTCUSD" || pair === "ETHUSD",
        window: TIMEFRAMES[tf]?.outputsize,
        shouldStop: () => techBacktestStop || Date.now() - started > 8 * 60_000,
        onProgress: async (m) => { try { await bot.editMessageText(`${head}\n${m}`, { chat_id: chatId, message_id: status.message_id }); } catch {} },
      });
      { const t = res.verdict.total.rs, m = t.length ? t.reduce((x, y) => x + y, 0) / t.length : 0;
        console.log(`[BacktestTech] ${pair} ${tf} ${profile}: verdict n=${t.length} meanR=${m.toFixed(3)} p=${res.verdict.randomP}`); }
      await deliverLong(bot, chatId, techBacktestReport(res), { editMessageId: status.message_id });
    } catch (e: any) {
      console.warn("[BacktestTech] error:", e?.message);
      try { await bot.sendMessage(chatId, `❌ فشل الاختبار: ${e?.message ?? e}`); } catch {}
    } finally { backtestRunning = false; techBacktestStop = false; }
  });

  // ── Callback Query ─────────────────────────────────────────────
  bot.on("callback_query", async (query) => {
    // Always acknowledge first — silently ignore if expired
    try { await bot.answerCallbackQuery(query.id); } catch {}

    try {
    if (!query.message || !isOwner(query.message.chat.id)) return;

    const chatId  = query.message.chat.id;
    const msgId   = query.message.message_id;
    let data      = query.data ?? "";
    const session = getSession(chatId);
    const bridgeSession = getBridgeSession(chatId);

    if (data.startsWith("dv:")) {
      if (data === "dv:on") await updateDerivSettings({ enabled: true });
      if (data === "dv:off") await updateDerivSettings({ enabled: false });
      if (data === "dv:src") { const s = await getDerivSettings(); await updateDerivSettings({ source: s.source === "convergence" ? "all" : "convergence" }); }
      if (data.startsWith("dv:stake:")) await updateDerivSettings({ stake: Number(data.split(":")[2]) || 10 });
      if (data === "dv:deltoken") await setDerivToken(null);
      const { text, kb } = await derivPanel();
      await withPlainFallback(text, { parse_mode: "HTML", reply_markup: kb }, (t, x) => bot.editMessageText(t, { chat_id: chatId, message_id: msgId, ...x }));
      return;
    }

    if (data.startsWith("ea:")) {
      if (data === "ea:on") await updateEaSettings({ enabled: true });
      if (data === "ea:off") await updateEaSettings({ enabled: false });
      if (data === "ea:token") await regenerateEaToken();
      const { text, kb } = await eaPanel();
      await withPlainFallback(text, { parse_mode: "HTML", reply_markup: kb }, (t, x) => bot.editMessageText(t, { chat_id: chatId, message_id: msgId, ...x }));
      return;
    }

    // Helper to edit the current message (prevents double-message on button press)
    async function editNav(text: string, opts: Partial<TelegramBot.EditMessageTextOptions> = {}) {
      try {
        await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, parse_mode: "Markdown", ...opts });
      } catch {
        await bot.sendMessage(chatId, text, { parse_mode: "Markdown", ...opts as any });
      }
    }

    // ═══ Full analysis behind a compact signal ═══════════════════
    if (data.startsWith("full:")) {
      const det = detailStore.get(data.slice(5));
      if (!det) { await bot.sendMessage(chatId, "⌛ انتهت صلاحية تفاصيل هذه الإشارة (يُحفظ آخر 40 إشارة فقط)."); return; }
      if (det.chart) await sendChartPhoto(bot, chatId, det.chart, det.caption);
      await deliverLong(bot, chatId, det.text);
      return;
    }

    // ═══ Bridge Menu Handlers ═══════════════════════════════════
    if (data === "pair_menu") {
      session.pair = undefined; session.tf = undefined;
      await sendPairsMenu(chatId, msgId);
      return;
    }

    if (data === "bridge:main") {
      bridgeSessions.set(chatId, {});
      await editNav("🏠 *القائمة الرئيسية*\n\nاختر القسم المطلوب:", { reply_markup: mainMenuKeyboard() });
      return;
    }

    // ── Chat AI ──
    if (data === "bridge:chat") {
      bridgeSession.mode = "chat"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId, "💬 *دردشة AI*\n\nاكتب رسالتك وسيرد عليك أقوى نموذج AI:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Code Agent ──
    if (data === "bridge:agent") {
      bridgeSession.mode = "agent"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId, "🤖 *وكيل الكود*\n\nاكتب ما تريد برمجته وسينفّذ الوكيل المهمة:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── App Builder ──
    if (data === "bridge:appbuilder") {
      bridgeSession.mode = "appbuilder"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId,
        "📱 *منشئ التطبيقات*\n\n" +
        "اكتب وصف التطبيق المطلوب بالتفصيل.\n\n" +
        "🤖 سأبني لك APK جاهز للتحميل تلقائياً!",
        { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Reverse Engineering ──
    if (data === "bridge:reverse") {
      bridgeSession.mode = "reverse"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId,
        "🔬 *الهندسة العكسية*\n\n" +
        "الصق الكود المراد تحليله أو اكتب وصف ما تريد فهمه.\n\n" +
        "🧠 Claude Opus + Gemini Pro سيحللانه معاً:",
        { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Office Suite ──
    if (data === "bridge:office") {
      bridgeSession.mode = "office"; bridgeSession.subStep = "choose";
      await editNav("📄 *الأعمال المكتبية*\n\nاختر نوع الملف:", {
        reply_markup: { inline_keyboard: [
          [{ text: "📊 عرض تقديمي", callback_data: "office:pptx" }, { text: "📝 تقرير Word", callback_data: "office:word" }],
          [{ text: "🏠 القائمة", callback_data: "bridge:main" }],
        ]},
      });
      return;
    }
    if (data === "office:pptx") {
      bridgeSession.subStep = "pptx";
      await bot.sendMessage(chatId, "📊 اكتب موضوع العرض التقديمي:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }
    if (data === "office:word") {
      bridgeSession.subStep = "word";
      await bot.sendMessage(chatId, "📝 اكتب موضوع التقرير:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Studies ──
    if (data === "bridge:studies") {
      bridgeSession.mode = "studies"; bridgeSession.subStep = "choose";
      await editNav("📊 *دراسات واستشارات*\n\nاختر التصنيف:", {
        reply_markup: { inline_keyboard: [
          [{ text: "🏗️ هندسة", callback_data: "study:engineering" }, { text: "💰 تجارة", callback_data: "study:commerce" }],
          [{ text: "📊 جدوى", callback_data: "study:investment" }, { text: "🏥 طب", callback_data: "study:medical" }],
          [{ text: "💻 تقنية", callback_data: "study:tech" }, { text: "🌾 زراعة", callback_data: "study:agriculture" }],
          [{ text: "🔬 عام", callback_data: "study:general" }],
          [{ text: "🏠 القائمة", callback_data: "bridge:main" }],
        ]},
      });
      return;
    }
    if (data.startsWith("study:")) {
      bridgeSession.subStep = "study_input";
      bridgeSession.data = { category: data.split(":")[1] };
      await bot.sendMessage(chatId, "✍️ اكتب وصف مشروعك بالتفصيل:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Prompt Factory ──
    if (data === "bridge:prompt") {
      bridgeSession.mode = "prompt"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId, "🪄 *مصنع البرومبت*\n\nاكتب فكرتك وسأحولها لبرومبت احترافي:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Mind Map ──
    if (data === "bridge:mindmap") {
      bridgeSession.mode = "mindmap"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId, "🗺️ *خرائط ذهنية*\n\nاكتب الموضوع أو المفهوم لإنشاء خريطة ذهنية منظمة:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── OSINT ──
    if (data === "bridge:osint") {
      bridgeSession.mode = "osint"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId, "🔍 *OSINT — استخبارات المصادر المفتوحة*\n\nاكتب اسم شخص، شركة، نطاق، أو أي هدف للبحث والتحليل:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Image Generation ──
    if (data === "bridge:image") {
      bridgeSession.mode = "image"; bridgeSession.subStep = "waiting";
      await bot.sendMessage(chatId, "🎨 *توليد صور AI*\n\nاكتب وصف الصورة المطلوبة:", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── EA Factory ──
    if (data === "bridge:ea") {
      bridgeSession.mode = "ea"; bridgeSession.subStep = "choose";
      await editNav("⚙️ *EA Factory — مصنع الخبراء*\n\nاختر نوع الاستراتيجية:", {
        reply_markup: { inline_keyboard: [
          [{ text: "📈 تقاطع المتوسطات (MA Crossover)", callback_data: "ea:ma_cross" }],
          [{ text: "📊 RSI العكسي (Reversal)", callback_data: "ea:rsi_reversal" }],
          [{ text: "💥 اختراق النطاق (Breakout)", callback_data: "ea:breakout" }],
          [{ text: "🎯 بولنجر باند (Bollinger)", callback_data: "ea:bollinger" }],
          [{ text: "✍️ استراتيجية مخصصة", callback_data: "ea:custom" }],
          [{ text: "🏠 القائمة", callback_data: "bridge:main" }],
        ]},
      });
      return;
    }
    if (data.startsWith("ea:") && ["ea:ma_cross","ea:rsi_reversal","ea:breakout","ea:bollinger","ea:custom"].includes(data)) {
      const eaNames: Record<string,string> = { ma_cross:"تقاطع المتوسطات", rsi_reversal:"RSI العكسي", breakout:"اختراق النطاق", bollinger:"بولنجر باند", custom:"مخصصة" };
      bridgeSession.data = { eaType: data.split(":")[1] };
      bridgeSession.subStep = "ea_params";
      await bot.sendMessage(chatId,
        `⚙️ *EA — ${eaNames[data.split(":")[1]]}*\n\n` +
        `صِف معاملات الاستراتيجية:\n` +
        `• الزوج والإطار الزمني\n• معاملات الإدخال (فترات، عتبات)\n• وقف الخسارة وهدف الربح\n\n` +
        `مثال: _EURUSD، H1، MA20 و MA50، SL=20 نقطة، TP=40 نقطة_`,
        { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } }
      );
      return;
    }

    // ── Executive Agent (Maintenance++) ──
    if (data === "bridge:executive") {
      bridgeSession.mode = "executive";
      await editNav("🚀 *المنفّذ التنفيذي الذكي*\n\nنظام صيانة وإصلاح ذاتي متكامل.\nاختر العملية:", {
        reply_markup: { inline_keyboard: [
          [{ text: "🔍 فحص شامل + تقرير", callback_data: "maint:scan" }],
          [{ text: "🟢 حالة النظام", callback_data: "maint:health" }],
          [{ text: "🧠 تشخيص AI ذكي", callback_data: "maint:diagnose" }],
          [{ text: "🚀 تنفيذ ذكي شامل (Auto-Fix)", callback_data: "exec:auto" }],
          [{ text: "🔧 إصلاح صفحة بعينها", callback_data: "exec:fix_page" }],
          [{ text: "🏠 القائمة", callback_data: "bridge:main" }],
        ]},
      });
      return;
    }
    if (data === "exec:auto") {
      await bot.sendMessage(chatId, "🚀 *تشغيل المنفّذ التنفيذي الشامل...*\n\n📊 المراحل:\n1️⃣ فحص سريع للمشروع\n2️⃣ تشخيص AI للأخطاء\n3️⃣ توليد وتطبيق الإصلاحات\n\n⏳ هذا قد يستغرق 1-2 دقيقة...", { parse_mode: "Markdown" });
      (async () => {
        try {
          const { autoExecute } = await import("../hayo/services/maintenance.js");
          const result = await autoExecute(process.cwd());
          let reply = `🚀 *نتائج المنفّذ التنفيذي:*\n\n`;
          reply += `📊 درجة الفحص: *${result.scan?.score || "N/A"}/100*\n`;
          if (result.diagnosis?.report) {
            reply += `\n🧠 *التشخيص:*\n${result.diagnosis.report.substring(0, 800)}\n`;
          }
          if (result.fixes && result.fixes.length > 0) {
            reply += `\n🔧 *تم تطبيق ${result.fixes.length} إصلاح:*\n`;
            result.fixes.slice(0, 5).forEach((f: any) => {
              reply += `\n✅ ${f.file || f.description?.substring(0, 60)}`;
            });
          } else {
            reply += `\n✅ لا إصلاحات ضرورية — المشروع سليم`;
          }
          await safeSend(chatId, reply.substring(0, 4000), { reply_markup: { inline_keyboard: [[{ text: "🔄 إعادة التنفيذ", callback_data: "exec:auto" }, { text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
        } catch (e: any) {
          await bot.sendMessage(chatId, `❌ خطأ في التنفيذ الذكي: ${e.message?.substring(0, 300)}`);
        }
      })();
      return;
    }
    if (data === "exec:fix_page") {
      bridgeSession.mode = "executive"; bridgeSession.subStep = "exec_input";
      await bot.sendMessage(chatId, "🔧 *إصلاح موجّه*\n\nاكتب وصف المشكلة أو اسم الصفحة/الملف المراد إصلاحه:\n\nمثال: _صفحة TradingAnalysis لا تعمل_ أو _خطأ في providers.ts_", { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
      return;
    }

    // ── Maintenance (legacy) ──
    if (data === "bridge:maintenance") {
      bridgeSession.mode = "maintenance";
      await editNav("🔧 *صيانة النظام*\n\nاختر العملية:", {
        reply_markup: { inline_keyboard: [
          [{ text: "🟢 حالة النظام", callback_data: "maint:health" }, { text: "🔍 فحص سريع", callback_data: "maint:scan" }],
          [{ text: "🧠 تشخيص AI", callback_data: "maint:diagnose" }],
          [{ text: "🚀 تنفيذ ذكي شامل", callback_data: "exec:auto" }],
          [{ text: "🏠 القائمة", callback_data: "bridge:main" }],
        ]},
      });
      return;
    }
    if (data === "maint:health") {
      await bot.sendMessage(chatId, "⏳ جاري فحص حالة النظام...");
      try {
        const { systemHealthCheck } = await import("../hayo/services/security.js");
        const health = await systemHealthCheck();
        const checks = Object.entries(health.checks).map(([k, v]: [string, any]) => `${v.ok ? "✅" : "❌"} ${k}: ${v.latency || v.error || "OK"}`).join("\n");
        await bot.sendMessage(chatId, `🏥 *حالة النظام: ${health.status}*\n\n${checks}`, { parse_mode: "Markdown" });
      } catch (e: any) { await bot.sendMessage(chatId, `❌ خطأ: ${e.message}`); }
      return;
    }
    if (data === "maint:scan") {
      await bot.sendMessage(chatId, "⏳ جاري الفحص السريع...");
      try {
        const { quickScan } = await import("../hayo/services/maintenance.js");
        const result = quickScan(process.cwd());
        const errors = result.diagnostics.filter(d => d.status === "error").length;
        const warnings = result.diagnostics.filter(d => d.status === "warning").length;
        await bot.sendMessage(chatId, `🔍 *نتيجة الفحص: ${result.score}/100*\n\n📁 ${result.scannedFiles} ملف | ${result.scannedLines} سطر\n❌ ${errors} أخطاء | ⚠️ ${warnings} تحذيرات`, { parse_mode: "Markdown" });
      } catch (e: any) { await bot.sendMessage(chatId, `❌ خطأ: ${e.message}`); }
      return;
    }
    if (data === "maint:diagnose") {
      bridgeSession.mode = "maintenance"; bridgeSession.subStep = "diagnose_input";
      await bot.sendMessage(chatId, "🧠 اكتب وصف المشكلة أو الصفحة المراد فحصها:");
      return;
    }

    // ── Pair selected ─────────────────────────────────────────
    if (data.startsWith("pair:")) {
      session.pair = data.split(":")[1];
      session.tf   = undefined;
      await sendTfMenu(chatId, msgId);
      return;
    }

    // ── Timeframe selected ────────────────────────────────────
    if (data.startsWith("tf:")) {
      session.tf = data.split(":")[1];
      if (!session.pair) { await sendPairsMenu(chatId, msgId); return; }
      await sendAnalysisMenu(chatId, msgId);
      return;
    }

    // ── Back navigation ───────────────────────────────────────
    if (data === "back:pairs") {
      session.pair = undefined;
      session.tf   = undefined;
      await sendPairsMenu(chatId, msgId);
      return;
    }
    if (data === "back:timeframes") {
      session.tf = undefined;
      if (!session.pair) { await sendPairsMenu(chatId, msgId); return; }
      await sendTfMenu(chatId, msgId);
      return;
    }

    // ── Auto-signals menu ─────────────────────────────────────
    if (data === "auto:menu") {
      await sendAutoMenu(chatId, msgId);
      return;
    }

    // ── Auto-signals settings ─────────────────────────────────
    if (data === "auto:noop") return;

    if (data === "auto:toggle") {
      autoConfig.enabled = !autoConfig.enabled;
      restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal);
      await sendAutoMenu(chatId, msgId);
      return;
    }

    if (data.startsWith("auto:cons:")) {
      autoConfig.minConsensus = parseInt(data.split(":")[2]);
      await sendAutoMenu(chatId, msgId);
      return;
    }

    if (data.startsWith("auto:aiconf:")) {
      autoConfig.minAIConfidence = parseInt(data.split(":")[2]);
      await sendAutoMenu(chatId, msgId);
      return;
    }

    if (data.startsWith("auto:pair:")) {
      const p = data.split(":")[2];
      if (p === "ALL") {
        const allKeys = Object.keys(PAIRS);
        autoConfig.pairs = autoConfig.pairs.length === allKeys.length ? [] : [...allKeys];
      } else if (autoConfig.pairs.includes(p)) {
        autoConfig.pairs = autoConfig.pairs.filter(x=>x!==p);
      } else {
        autoConfig.pairs.push(p);
      }
      await sendAutoMenu(chatId, msgId);
      return;
    }

    if (data === "auto:mode:forex" || data === "auto:mode:binary") {
      autoConfig.binary = data === "auto:mode:binary";
      if (autoConfig.binary) autoConfig.intervalMinutes = 1;
      if (autoConfig.enabled) restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal); // binary scans are minute-aligned
      await sendAutoMenu(chatId, msgId);
      return;
    }
    if (data.startsWith("auto:exp:")) {
      const n = parseInt(data.split(":")[2]);
      if ([0, 3, 5, 7, 10].includes(n)) autoConfig.binaryExpiry = n;
      await sendAutoMenu(chatId, msgId);
      return;
    }
    if (data === "auto:binweights:toggle") {
      autoConfig.binaryUseWeights = !autoConfig.binaryUseWeights;
      if (autoConfig.enabled) restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal);
      await sendAutoMenu(chatId, msgId);
      return;
    }
    if (data.startsWith("fus:")) {
      const f = autoConfig.fusion;
      if (data.startsWith("fus:rsi:")) { await sendFusionMenu(chatId, msgId, Number(data.split(":")[2]) || 1); return; }
      if (data === "fus:alert:dot" || data === "fus:alert:close") {
        autoConfig.fusionAlertDot = data === "fus:alert:dot";
        persistAutoConfig();
        if (autoConfig.enabled) restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal);  // scan cadence depends on it
        await sendFusionMenu(chatId, msgId);
        return;
      }
      if (data.startsWith("fus:set:")) {
        const field = data.slice("fus:set:".length), key = fusionFieldKey(field), lim = FUSION_LIMITS[key];
        if (!lim) return;
        fusionInput.set(chatId, field);
        const rsiTag = field.startsWith("rsi.") ? ` — RSI ${field.split(".")[1]}` : "";
        await bot.sendMessage(chatId, `✏️ <b>${FUSION_LABELS[key] ?? key}${rsiTag}</b>\nالقيمة الحالية: <code>${fusionFieldValue(field)}</code>\nأرسل القيمة الجديدة (من ${lim[0]} إلى ${lim[1]}):`, { parse_mode: "HTML" });
        return;
      }
      if (data.startsWith("fus:sig:")) f.signalMode = Number(data.split(":")[2]) as 1 | 2 | 3;
      if (data === "fus:all") f.requireAll = !f.requireAll;
      if (data.startsWith("fus:seq:")) f.seqMode = Number(data.split(":")[2]) as 0 | 1 | 2;
      if (data.startsWith("fus:tg:")) f.trendGate = Number(data.split(":")[2]) as 0 | 1 | 2;
      if (data === "fus:htf") f.useHtf = !f.useHtf;
      if (data.startsWith("fus:sr:")) f.srGate = Number(data.split(":")[2]) as 0 | 1 | 2;
      if (data === "fus:reset") autoConfig.fusion = normalizeFusion(DEFAULT_FUSION);
      else autoConfig.fusion = normalizeFusion(f);
      persistAutoConfig();
      await sendFusionMenu(chatId, msgId);
      return;
    }
    if (data === "auto:bintech:toggle") {
      autoConfig.binaryUseTech = !autoConfig.binaryUseTech;
      if (autoConfig.enabled) restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal); // adds/removes the after-close pass
      await sendAutoMenu(chatId, msgId);
      return;
    }
    if (["auto:binfusion:toggle", "auto:bintrap:toggle", "auto:bintmasr:toggle", "auto:binbox:toggle"].includes(data)) {
      if (data === "auto:binfusion:toggle") autoConfig.binaryUseFusion = !autoConfig.binaryUseFusion;
      else if (data === "auto:bintrap:toggle") autoConfig.binaryUseTrap = !autoConfig.binaryUseTrap;
      else if (data === "auto:bintmasr:toggle") autoConfig.binaryUseTmaSr = !autoConfig.binaryUseTmaSr;
      else autoConfig.binaryUseBox = !autoConfig.binaryUseBox;
      // the scan passes depend on the engines (pre-close FUSION / post-close others)
      if (autoConfig.enabled) restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal);
      await sendAutoMenu(chatId, msgId);
      return;
    }

    if (data === "auto:ai:on" || data === "auto:ai:off") {
      autoConfig.useAI = data === "auto:ai:on";
      await sendAutoMenu(chatId, msgId);
      return;
    }

    if (data === "auto:now") {
      if (!autoConfig.pairs.length || !autoConfig.timeframes.length) {
        await bot.sendMessage(chatId, "⚠️ اختر زوجاً واحداً وإطاراً واحداً على الأقل.", { reply_markup: { inline_keyboard: [[{ text: "⚙️ الإعدادات", callback_data: "auto:menu" }]] } });
        return;
      }
      const n = autoConfig.pairs.length * autoConfig.timeframes.length;
      await bot.editMessageText(
        `📡 <b>جاري الفحص...</b>\n${autoConfig.pairs.length} زوج × ${autoConfig.timeframes.length} إطار = ${n} فحص (${autoConfig.useAI ? "مع AI" : "بدون AI"})\n<i>ستصلك الإشارات القوية فور ظهورها، ثم ملخص الفحص.</i>`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML" });
      const sum = await runAutoScan(bot, ownerChatId, lastSignalTimeLocal, true);
      const head = sum.busy ? "⏳ فحص آخر قيد التشغيل — حاول بعد قليل." : `✅ <b>اكتمل الفحص</b>: ${sum.checked} فحص — ${sum.sent} إشارة أُرسلت`;
      await deliverLong(bot, chatId, [head, "", ...sum.lines.slice(0, 120)].join("\n"), { replyMarkup: { inline_keyboard: [[{ text: "⚙️ الإعدادات", callback_data: "auto:menu" }, { text: "🏠 القائمة", callback_data: "back:pairs" }]] } });
      return;
    }

    if (data.startsWith("auto:tf:")) {
      const t = data.split(":")[2];
      if (t === "ALL") {
        const all = Object.keys(TIMEFRAMES);
        autoConfig.timeframes = autoConfig.timeframes.length === all.length ? [] : [...all];
      } else if (autoConfig.timeframes.includes(t)) {
        autoConfig.timeframes = autoConfig.timeframes.filter(x=>x!==t);
      } else {
        autoConfig.timeframes.push(t);
      }
      await sendAutoMenu(chatId, msgId);
      return;
    }

    if (data.startsWith("auto:interval:")) {
      autoConfig.intervalMinutes = autoConfig.binary ? 1 : parseInt(data.split(":")[2]);
      if (autoConfig.enabled) restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal);
      await sendAutoMenu(chatId, msgId);
      return;
    }

    // ── Convergence (التطابق) ────────────────────────────────
    if (data.startsWith("conv:pair:")) {
      const k = data.split(":")[2];
      const all = Object.keys(PAIRS);
      let next = [...convergenceConfig.pairs];
      if (k === "ALL") next = next.length === all.length ? [] : [...all];
      else if (next.includes(k)) next = next.filter(x => x !== k);
      else if (PAIRS[k]) next.push(k);
      setConvergenceConfig({ pairs: next });
      // re-open the menu with the updated ticks
      data = "conv:menu";
    }

    if (data === "conv:menu") {
      const c = convergenceConfig;
      const text = [
        `🎯 <b>نظام التطابق</b>`,
        ``,
        `الحالة: ${c.enabled ? "✅ <b>مفعّل</b>" : "❌ <b>معطّل</b>"}`,
        `الفحص: كل <code>${c.intervalMinutes}</code> دقائق`,
        `النوع: ${c.useAI ? "🤖 <b>مع AI</b> (القرار = الأكثر توافقاً بين النماذج)" : "⚡ <b>بدون AI</b> (قرار فني)"}`,
        `الأزواج: <code>${c.pairs.length === Object.keys(PAIRS).length ? `جميع الأزواج — SCAN (${c.pairs.length})` : c.pairs.map(x => PAIRS[x]?.label || x).join(", ") || "لا يوجد"}</code>`,
        `الفريمات: <code>${CONVERGENCE_PRESETS[c.preset].label}</code>`,
        ``,
        `<i>عند تطابق الاتجاه في الفريمات الثلاثة + موافقة القرار النهائي تصل إشارة تلقائية.</i>`,
      ].join("\n");

      const kb: TelegramBot.InlineKeyboardMarkup = {
        inline_keyboard: [
          [{ text: c.enabled ? "🔴 إيقاف التطابق التلقائي" : "🟢 تفعيل التطابق التلقائي", callback_data: "conv:toggle" }],
          [{ text: "▶️ فحص فوري الآن", callback_data: "conv:now" }],
          [{ text: "━━ نوع التحليل ━━", callback_data: "conv:noop" }],
          [
            { text: `${c.useAI ? "✅ " : ""}🤖 مع AI`, callback_data: "conv:ai:on" },
            { text: `${!c.useAI ? "✅ " : ""}⚡ بدون AI (فني)`, callback_data: "conv:ai:off" },
          ],
          [{ text: `━━ الأزواج (${c.pairs.length}/${Object.keys(PAIRS).length}) ━━`, callback_data: "conv:noop" }],
          [{ text: `${c.pairs.length === Object.keys(PAIRS).length ? "✅ " : ""}جميع الأزواج (SCAN)`, callback_data: "conv:pair:ALL" }],
          ...chunk(Object.keys(PAIRS).map(k => ({ text: `${c.pairs.includes(k) ? "✅ " : ""}${PAIRS[k].label}`, callback_data: `conv:pair:${k}` })), 3),
          [{ text: "━━ فترة الفحص ━━", callback_data: "conv:noop" }],
          [
            { text: `${c.intervalMinutes===1?"✅ ":""}1د`, callback_data: "conv:int:1" },
            { text: `${c.intervalMinutes===2?"✅ ":""}2د`, callback_data: "conv:int:2" },
            { text: `${c.intervalMinutes===3?"✅ ":""}3د`, callback_data: "conv:int:3" },
            { text: `${c.intervalMinutes===5?"✅ ":""}5د`, callback_data: "conv:int:5" },
          ],
          [
            { text: `${c.intervalMinutes===7?"✅ ":""}7د`, callback_data: "conv:int:7" },
            { text: `${c.intervalMinutes===10?"✅ ":""}10د`, callback_data: "conv:int:10" },
            { text: `${c.intervalMinutes===15?"✅ ":""}15د`, callback_data: "conv:int:15" },
          ],
          [{ text: "━━ الفريمات المتطابقة ━━", callback_data: "conv:noop" }],
          ...(Object.keys(CONVERGENCE_PRESETS) as ConvergencePreset[]).map(k => [
            { text: `${c.preset === k ? "✅ " : ""}${CONVERGENCE_PRESETS[k].label}`, callback_data: `conv:preset:${k}` },
          ]),
          [{ text: "◀️ رجوع", callback_data: "back:pairs" }],
        ],
      };

      if (msgId) {
        await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, parse_mode: "HTML", reply_markup: kb });
      } else {
        await bot.sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: kb });
      }
      return;
    }

    if (data === "conv:noop" || data === "noop") return;

    if (data === "conv:toggle") {
      convergenceConfig.enabled = !convergenceConfig.enabled;
      persistConvergenceConfig();
      restartConvergenceScanner(bot, ownerChatId);
      await bot.editMessageText(
        `🎯 التطابق: ${convergenceConfig.enabled ? "✅ <b>مفعّل</b> — يتم فحص جميع الأزواج كل ${convergenceConfig.intervalMinutes} دقائق" : "❌ <b>معطّل</b>"}`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "◀️ إعدادات التطابق", callback_data: "conv:menu" }, { text: "🏠 القائمة", callback_data: "back:pairs" }]] } }
      );
      return;
    }

    if (data === "conv:ai:on" || data === "conv:ai:off") {
      setConvergenceConfig({ useAI: data === "conv:ai:on" });
      await bot.editMessageText(`✅ نوع التحليل في التطابق: <b>${convergenceConfig.useAI ? "مع AI" : "بدون AI (فني)"}</b>`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "◀️ إعدادات التطابق", callback_data: "conv:menu" }]] } });
      return;
    }

    if (data.startsWith("conv:preset:")) {
      const k = data.split(":")[2] as ConvergencePreset;
      if (CONVERGENCE_PRESETS[k]) setConvergenceConfig({ preset: k });
      await bot.editMessageText(`✅ فريمات التطابق: <b>${CONVERGENCE_PRESETS[convergenceConfig.preset].label}</b>`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "◀️ إعدادات التطابق", callback_data: "conv:menu" }]] } });
      return;
    }

    if (data.startsWith("conv:int:")) {
      convergenceConfig.intervalMinutes = parseInt(data.split(":")[2]);
      persistConvergenceConfig();
      if (convergenceConfig.enabled) restartConvergenceScanner(bot, ownerChatId);
      await bot.editMessageText(
        `🎯 فترة الفحص: <code>${convergenceConfig.intervalMinutes}</code> دقائق`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "◀️ إعدادات التطابق", callback_data: "conv:menu" }]] } }
      );
      return;
    }

    if (data === "conv:now") {
      const c = convergenceConfig;
      if (!c.pairs.length) {
        await bot.sendMessage(chatId, "⚠️ اختر زوجاً واحداً على الأقل في إعدادات التطابق.", { reply_markup: { inline_keyboard: [[{ text: "◀️ إعدادات التطابق", callback_data: "conv:menu" }]] } });
        return;
      }
      const estMin = Math.max(1, Math.round(c.pairs.length * 3 * 3.5 / 60));
      await bot.editMessageText(
        `🎯 <b>جاري فحص التطابق...</b>\n${c.pairs.length} زوج × ${CONVERGENCE_PRESETS[c.preset].label} (${c.useAI ? "مع AI" : "بدون AI"})\n⏱ المدة التقريبية: ~${estMin} دقيقة\n<i>تصلك إشارة لكل تطابق فور حدوثه، ثم ملخص الفحص.</i>`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML" }
      );
      const sum = await runConvergenceScan(bot, ownerChatId, true);
      const head = sum.busy ? "⏳ فحص تطابق آخر قيد التشغيل — حاول بعد قليل." : `✅ <b>اكتمل فحص التطابق</b>: ${sum.checked} زوج — ${sum.sent} إشارة أُرسلت`;
      await deliverLong(bot, chatId, [head, "", ...sum.lines].join("\n"), {
        replyMarkup: { inline_keyboard: [[{ text: "◀️ إعدادات التطابق", callback_data: "conv:menu" }, { text: "🏠 القائمة", callback_data: "back:pairs" }]] },
      });
      return;
    }

    // ── Analyze ───────────────────────────────────────────────
    if (data.startsWith("analyze:")) {
      const type = data.split(":")[1];
      const { pair, tf } = session;
      if (!pair || !tf) { await sendPairsMenu(chatId, msgId); return; }

      const p = PAIRS[pair];
      const loadingMsg = await bot.sendMessage(chatId,
        type === "quick"
          ? `${p.flag} <b>${p.label}</b> | <code>${tf}</code>\n\n⏳ جاري الحساب...`
          : `${p.flag} <b>${p.label}</b> | <code>${tf}</code>\n\n⏳ جاري جلب البيانات...\n🔄 15 استراتيجية + 4 فلاتر\n📸 التقاط الشارت الحي\n🤖 5 نماذج AI تقرأ الشارت وتحلل...\n<i>لحظات (30-90 ثانية)</i>`,
        { parse_mode:"HTML" }
      );
      const loadMsgId = loadingMsg.message_id;

      try {
        const marketData = await fetchMarket(pair, TIMEFRAMES[tf], { useTwelveData: true });
        if (type === "quick") {
          const [news, htfBias] = await Promise.all([fetchEconomicNews(pair), computeHtfBias(pair, tf)]);
          (marketData as any).htfBias = htfBias;
          await attachProReport(pair, tf, marketData, news);
          await journalRecommendation(pair, TIMEFRAMES[tf].interval, computeRecommendation(pair, marketData, [], news), "tg-manual-tech");
          await deliverLong(bot, chatId, buildQuickMsg(pair, tf, marketData, news, await journalStatsLine((marketData as any).proReport ? "pro" : "forex")), {
            editMessageId: loadMsgId, replyMarkup: afterResultKeyboard(),
          });
        } else {
          await bot.editMessageText(
            `${p.flag} <b>${p.label}</b> | <code>${tf}</code>\n\n✅ تم جلب البيانات\n📰 جلب الأخبار + 📸 التقاط الشارت...\n🤖 5 نماذج AI تقرأ الشارت وتحلل الآن...\n<i>لحظات (30-90 ثانية)</i>`,
            { chat_id:chatId, message_id:loadMsgId, parse_mode:"HTML" }
          );
          const [news, chart, htfBias] = await Promise.all([fetchEconomicNews(pair), renderPairChart(pair, tf, marketData), computeHtfBias(pair, tf)]);
          (marketData as any).htfBias = htfBias;
          await attachProReport(pair, tf, marketData, news);
          const aiResults = await runAI(pair, tf, marketData, news, chart, htfBias);
          await journalRecommendation(pair, TIMEFRAMES[tf].interval, computeRecommendation(pair, marketData, aiResults, news), "tg-manual");
          await deliverLong(bot, chatId, buildAIMsg(pair, tf, marketData, aiResults, false, news, htfBias, await journalStatsLine((marketData as any).proReport ? "pro" : "forex")), {
            editMessageId: loadMsgId, replyMarkup: afterResultKeyboard(),
          });
          await sendChartPhoto(bot, chatId, chart, `📸 ${p.label} | ${tf} — الشارت الحي الذي قرأته نماذج AI`);
        }
      } catch (err: any) {
        try {
          await bot.editMessageText(`❌ خطأ: ${err.message}\n\nاضغط /menu للمحاولة مجدداً`,
            { chat_id:chatId, message_id:loadMsgId, parse_mode:"HTML" });
        } catch {}
      }
      return;
    }

    } catch (outerErr: any) {
      console.error("[TelegramBot] Callback handler error:", outerErr?.message || outerErr);
    }
  });

  // ── Unknown text ───────────────────────────────────────────────
  bot.on("message", async (msg) => {
    try {
      if (!isOwner(msg.chat.id)) return;
      if (!msg.text || msg.text.startsWith("/")) return;

      const chatId = msg.chat.id;
      const text = msg.text.trim();
      const bs = getBridgeSession(chatId);

      // HAYO ULTIMATE FUSION setting waiting for a typed value
      const fusionField = fusionInput.get(chatId);
      if (fusionField) {
        const err = setFusionField(fusionField, text);
        if (err) { await bot.sendMessage(chatId, `❌ ${err}\nأرسل القيمة مرة أخرى:`); return; }
        fusionInput.delete(chatId);
        await bot.sendMessage(chatId, `✅ تم الحفظ: <code>${fusionFieldValue(fusionField)}</code>`, { parse_mode: "HTML" });
        await sendFusionMenu(chatId, undefined, fusionField.startsWith("rsi.") ? Number(fusionField.split(".")[1]) : undefined);
        return;
      }

      // ═══ Bridge Mode Processing ═══
      if (bs.mode) {
        const APP_URL = process.env.APP_URL || "http://localhost:5000";

        // ── Chat AI ──
        if (bs.mode === "chat") {
          await bot.sendMessage(chatId, "⏳ AI يفكر...");
          try {
            const { callPowerAI } = await import("../hayo/providers.js");
            const result = await callPowerAI("أنت مساعد ذكي شامل. أجب بدقة وإيجاز.", text, 4000);
            await safeSend(chatId, `🤖 *${result.modelUsed}:*\n\n${result.content}`, { reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          return;
        }

        // ── Code Agent ──
        if (bs.mode === "agent") {
          await bot.sendMessage(chatId, "⏳ وكيل الكود يعمل...");
          try {
            const { callPowerAI } = await import("../hayo/providers.js");
            const result = await callPowerAI("أنت مبرمج خبير. اكتب كود نظيف وقابل للتشغيل مع شرح.", text, 8000);
            await safeSend(chatId, `💻 *الكود:*\n\n${result.content}`, { reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          return;
        }

        // ── App Builder ──
        if (bs.mode === "appbuilder") {
          bs.mode = undefined;
          const appDesc = text;
          const appName = text.substring(0, 28).trim() || "HayoApp";

          await bot.sendMessage(chatId,
            `📱 *بدء بناء التطبيق*\n\n` +
            `📝 الوصف: ${appDesc.substring(0, 120)}\n\n` +
            `⏳ الخطوات:\n1️⃣ توليد الكود بالذكاء الاصطناعي\n2️⃣ مراجعة وإصلاح الكود\n3️⃣ إرسال للبناء على Expo EAS\n4️⃣ إشعارك عند الانتهاء\n\n` +
            `⏱️ المدة المتوقعة: 10-20 دقيقة`,
            { parse_mode: "Markdown" }
          );

          // Run build pipeline in background — don't await
          (async () => {
            try {
              const { callPowerAI } = await import("../hayo/providers.js");
              const { createExpoProject, submitEASBuild, aiReviewAndFix, checkEASBuildStatus, cleanupProjectDir } = await import("../hayo/services/eas-builder.js");

              // ── Step 1: Generate code ──
              await bot.sendMessage(chatId, "1️⃣ 🤖 جاري توليد كود التطبيق...");
              const codeResult = await callPowerAI(
                `أنت مطور React Native/Expo محترف. أنشئ كود App.tsx كامل وجاهز للبناء.
القواعد الصارمة:
- ملف واحد فقط (App.tsx) يبدأ بـ import React ويحتوي export default
- الحزم المسموح بها فقط: react-native, expo-status-bar, @expo/vector-icons, expo-linear-gradient, expo-haptics, expo-blur, @react-native-async-storage/async-storage, expo-clipboard
- ممنوع: react-navigation, expo-router, expo-camera, expo-av, expo-font, useFonts
- ممنوع: registerRootComponent في App.tsx (يكون في index.js منفصل)
- ممنوع: StatusBar من react-native — استخدم expo-status-bar
- استخدم فقط: fontFamily: "sans-serif" أو "monospace"
- أعد الكود فقط بدون أي شرح`,
                `أنشئ تطبيق موبايل: ${appDesc}`, 10000
              );

              let rawCode = codeResult.content.replace(/^```(?:tsx?|javascript|jsx|js)?\n?/im, "").replace(/\n?```\s*$/im, "").trim();

              // ── Step 2: AI Review & Fix ──
              await bot.sendMessage(chatId, "2️⃣ 🔍 مراجعة الكود وإصلاح المشاكل...");
              const reviewed = await aiReviewAndFix(rawCode);
              const finalCode = reviewed.fixedCode;

              if (reviewed.issues.length > 0) {
                await bot.sendMessage(chatId, `🔧 تم إصلاح ${reviewed.issues.length} مشكلة:\n• ${reviewed.issues.slice(0, 3).join("\n• ")}`);
              }

              // ── Step 3: Create Expo Project ──
              await bot.sendMessage(chatId, "3️⃣ 📦 إنشاء مشروع Expo وتثبيت الحزم (4-6 دقائق)...");
              const { projectDir, slug } = await createExpoProject(appName, finalCode);

              // ── Step 4: Submit to EAS ──
              await bot.sendMessage(chatId, "4️⃣ 🚀 إرسال للبناء على Expo EAS...");
              let buildResult;
              try {
                buildResult = await submitEASBuild(projectDir, slug);
              } catch (buildErr: any) {
                // If first try fails, run AI fix with the error and retry once
                await bot.sendMessage(chatId, "⚠️ فشل أولي — جاري إصلاح الكود بناءً على الخطأ...");
                const retried = await aiReviewAndFix(finalCode, buildErr.message);
                const { projectDir: pDir2, slug: slug2 } = await createExpoProject(appName + "2", retried.fixedCode);
                buildResult = await submitEASBuild(pDir2, slug2);
                cleanupProjectDir(projectDir);
              }

              await bot.sendMessage(chatId,
                `✅ *تم إرسال البناء!*\n\n` +
                `🆔 معرّف البناء: \`${buildResult.expoJobId}\`\n` +
                `📊 متابعة التقدم:\n${buildResult.buildLogsUrl}\n\n` +
                `⏱️ سيستغرق البناء 8-15 دقيقة على Expo EAS.\nسأُعلمك فور الانتهاء!`,
                { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "📊 متابعة البناء", url: buildResult.buildLogsUrl }], [{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } }
              );

              // ── Step 5: Poll for completion ──
              let attempts = 0;
              const maxAttempts = 40; // 40 * 30s = 20 min
              const pollTimer = setInterval(async () => {
                attempts++;
                try {
                  const status = await checkEASBuildStatus(buildResult.expoJobId, buildResult.expoSlug);

                  if (status.status === "finished" && status.downloadUrl) {
                    clearInterval(pollTimer);
                    cleanupProjectDir(projectDir);
                    await bot.sendMessage(chatId,
                      `🎉 *اكتمل البناء!*\n\n` +
                      `📥 رابط التحميل:\n${status.downloadUrl}\n\n` +
                      `⏰ الرابط صالح لـ 30 يوماً`,
                      { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "📥 تحميل APK", url: status.downloadUrl }], [{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } }
                    );
                  } else if (status.status === "errored") {
                    clearInterval(pollTimer);
                    cleanupProjectDir(projectDir);
                    await bot.sendMessage(chatId,
                      `❌ *فشل البناء*\n\n${status.errorMessage || "خطأ غير محدد"}\n\n` +
                      `🔗 السجلات الكاملة:\n${buildResult.buildLogsUrl}`,
                      { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "📋 عرض السجلات", url: buildResult.buildLogsUrl }], [{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } }
                    );
                  } else if (status.status === "cancelled") {
                    clearInterval(pollTimer);
                    cleanupProjectDir(projectDir);
                    await bot.sendMessage(chatId, "🚫 تم إلغاء البناء");
                  } else if (attempts >= maxAttempts) {
                    clearInterval(pollTimer);
                    await bot.sendMessage(chatId,
                      `⏰ *انتهت مهلة المتابعة*\n\nيمكنك متابعة البناء يدوياً:\n${buildResult.buildLogsUrl}`,
                      { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "📊 متابعة البناء", url: buildResult.buildLogsUrl }]] } }
                    );
                  }
                } catch { /* polling error — ignore, try again */ }
              }, 30_000); // poll every 30 seconds

            } catch (e: any) {
              await bot.sendMessage(chatId, `❌ *خطأ في البناء*\n\n${e.message?.substring(0, 400) || "خطأ غير معروف"}`, { parse_mode: "Markdown" });
            }
          })();

          return;
        }

        // ── Office: PPTX ──
        if (bs.mode === "office" && bs.subStep === "pptx") {
          await bot.sendMessage(chatId, "⏳ 📊 جاري إنشاء العرض التقديمي...");
          try {
            const res = await fetch(`${APP_URL}/api/office/generate-pptx`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ topic: text, slideCount: 10, style: "professional", language: "ar" }),
            });
            if (res.ok) {
              const buffer = await res.arrayBuffer();
              await bot.sendDocument(chatId, Buffer.from(buffer), { caption: `📊 ${text}` }, { filename: `${text.substring(0, 20)}.pptx`, contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" });
            } else {
              await bot.sendMessage(chatId, "❌ فشل الإنشاء — جرّب من المنصة مباشرة");
            }
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          bs.mode = undefined;
          return;
        }

        // ── Office: Word ──
        if (bs.mode === "office" && bs.subStep === "word") {
          await bot.sendMessage(chatId, "⏳ 📝 جاري إنشاء التقرير...");
          try {
            const res = await fetch(`${APP_URL}/api/office/generate-report`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ topic: text, type: "business", language: "ar", pageCount: 5 }),
            });
            if (res.ok) {
              const buffer = await res.arrayBuffer();
              await bot.sendDocument(chatId, Buffer.from(buffer), { caption: `📝 ${text}` }, { filename: `تقرير-${text.substring(0, 15)}.docx`, contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
            } else {
              await bot.sendMessage(chatId, "❌ فشل الإنشاء");
            }
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          bs.mode = undefined;
          return;
        }

        // ── Studies ──
        if (bs.mode === "studies" && bs.subStep === "study_input") {
          const category = bs.data?.category || "general";
          await bot.sendMessage(chatId, `⏳ 📊 جاري إنشاء الدراسة (${category})... قد يستغرق دقيقتين`);
          try {
            const res = await fetch(`${APP_URL}/api/studies/generate`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ category, userInput: text, detailLevel: "detailed" }),
            });
            const data = await res.json();
            if (data.study) {
              await safeSend(chatId, `📊 *الدراسة — ${category}*\n\n${data.study}\n\n🤖 نموذج: ${data.modelUsed || "AI"}`, { reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
            } else {
              await bot.sendMessage(chatId, `❌ ${data.error || "فشل الإنشاء"}`);
            }
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          bs.mode = undefined;
          return;
        }

        // ── EA Factory ──
        if (bs.mode === "ea" && (bs.subStep === "ea_params" || bs.subStep === "waiting")) {
          await bot.sendMessage(chatId, "⏳ ⚙️ جاري توليد كود EA بـ MQL5...");
          try {
            const { callPowerAI } = await import("../hayo/providers.js");
            const eaType = bs.data?.eaType || "custom";
            const eaSystemPrompts: Record<string, string> = {
              ma_cross:     "أنت خبير في برمجة MQL5. اكتب Expert Advisor كامل لاستراتيجية تقاطع المتوسطات المتحركة. اشمل: إدارة المخاطر، وقف الخسارة، هدف الربح، TrailingStop اختياري. أعد الكود فقط مع تعليقات عربية.",
              rsi_reversal: "أنت خبير في برمجة MQL5. اكتب Expert Advisor كامل لاستراتيجية RSI العكسية (ذروة شراء/بيع). اشمل: إدارة المخاطر، وقف الخسارة، هدف الربح. أعد الكود فقط مع تعليقات عربية.",
              breakout:     "أنت خبير في برمجة MQL5. اكتب Expert Advisor كامل لاستراتيجية اختراق النطاق (High/Low Breakout). اشمل: إدارة المخاطر، وقف الخسارة، هدف الربح. أعد الكود فقط مع تعليقات عربية.",
              bollinger:    "أنت خبير في برمجة MQL5. اكتب Expert Advisor كامل لاستراتيجية بولنجر باند (Bollinger Bands). اشمل: إدارة المخاطر، وقف الخسارة، هدف الربح. أعد الكود فقط مع تعليقات عربية.",
              custom:       "أنت خبير في برمجة MQL5. اكتب Expert Advisor كامل للاستراتيجية الموصوفة. اشمل: إدارة المخاطر، وقف الخسارة، هدف الربح. أعد الكود فقط مع تعليقات عربية.",
            };
            const result = await callPowerAI(eaSystemPrompts[eaType] || eaSystemPrompts.custom, `المعاملات: ${text}`, 8000);
            // Send as file if code is long, otherwise as message
            const code = result.content;
            if (code.length > 2000) {
              const buf = Buffer.from(code, "utf-8");
              await bot.sendDocument(chatId, buf,
                { caption: `⚙️ EA جاهز (${eaType}) — ${text.substring(0, 40)}` },
                { filename: `EA_${eaType}_${Date.now()}.mq5`, contentType: "text/plain" }
              );
            } else {
              await safeSend(chatId, `⚙️ *كود EA جاهز:*\n\n\`\`\`mql5\n${code}\n\`\`\``, {
                reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] }
              });
            }
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          bs.mode = undefined;
          return;
        }

        // ── Prompt Factory ──
        if (bs.mode === "prompt") {
          await bot.sendMessage(chatId, "⏳ 🪄 جاري توليد البرومبت...");
          try {
            const res = await fetch(`${APP_URL}/api/prompt-factory/generate`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ request: text }),
            });
            const data = await res.json();
            await safeSend(chatId, `🪄 *البرومبت الاحترافي:*\n\n${data.result || "فشل"}`, { reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          return;
        }

        // ── Image Generation ──
        if (bs.mode === "image") {
          await bot.sendMessage(chatId, "⏳ 🎨 جاري توليد الصورة...");
          try {
            const res = await fetch(`${APP_URL}/api/chat/generate-image`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ prompt: text }),
            });
            const data = await res.json();
            if (data.imageUrl) {
              if (data.imageUrl.startsWith("data:")) {
                // SVG data URL — send as document
                const svgBuffer = Buffer.from(data.imageUrl.split(",")[1], "base64");
                await bot.sendDocument(chatId, svgBuffer, { caption: `🎨 ${text}` }, { filename: "image.svg", contentType: "image/svg+xml" });
              } else {
                await bot.sendPhoto(chatId, data.imageUrl, { caption: `🎨 ${text}\n🤖 ${data.model}` });
              }
            } else {
              await bot.sendMessage(chatId, `❌ ${data.error || "فشل التوليد"}`);
            }
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          return;
        }

        // ── Maintenance Diagnose ──
        if (bs.mode === "maintenance" && bs.subStep === "diagnose_input") {
          await bot.sendMessage(chatId, "⏳ 🧠 AI يشخّص المشكلة...");
          try {
            const { aiDiagnose, getProjectStructure } = await import("../hayo/services/maintenance.js");
            const root = process.cwd();
            const structure = getProjectStructure(root);
            const files = structure.files.slice(0, 8).map(f => f.path);
            const result = await aiDiagnose(files, root, text);
            let reply = `🧠 *تقرير التشخيص:*\n\n${result.report.substring(0, 3000)}`;
            if (result.fixes?.length > 0) {
              reply += `\n\n🔧 *${result.fixes.length} إصلاحات مقترحة:*\n`;
              result.fixes.slice(0, 5).forEach((f: any) => { reply += `\n📄 ${f.file}: ${f.description.substring(0, 100)}`; });
            }
            await safeSend(chatId, reply, { reply_markup: { inline_keyboard: [[{ text: "🏠 القائمة", callback_data: "bridge:main" }]] } });
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          bs.mode = undefined;
          return;
        }

        // ── Executive Agent — Guided Fix ──
        if (bs.mode === "executive" && bs.subStep === "exec_input") {
          await bot.sendMessage(chatId, `⏳ 🚀 المنفّذ الذكي يعمل على: "${text.substring(0, 60)}..."\n\n📊 المراحل: فحص → تشخيص → إصلاح`);
          bs.mode = undefined; bs.subStep = undefined;
          (async () => {
            try {
              const { aiDiagnose, getProjectStructure, quickScan } = await import("../hayo/services/maintenance.js");
              const root = process.cwd();
              // Step 1: Scan
              await bot.sendMessage(chatId, "1️⃣ 🔍 جاري فحص المشروع...");
              const scan = quickScan(root);
              await bot.sendMessage(chatId, `✅ الفحص: ${scan.score}/100 | ${scan.scannedFiles} ملف | ${scan.diagnostics.filter((d: any) => d.status === "error").length} أخطاء`);
              // Step 2: Diagnose with user context
              await bot.sendMessage(chatId, "2️⃣ 🧠 AI يشخّص المشكلة المحددة...");
              const structure = getProjectStructure(root);
              const files = structure.files.slice(0, 10).map((f: any) => f.path);
              const diagnosis = await aiDiagnose(files, root, text);
              await bot.sendMessage(chatId, `✅ التشخيص جاهز — ${diagnosis.fixes?.length || 0} إصلاح مقترح`);
              // Step 3: Report
              let reply = `🚀 *نتيجة التنفيذ الذكي:*\n\n📋 *السياق:* ${text.substring(0, 100)}\n\n`;
              reply += `📊 *الفحص:* ${scan.score}/100\n`;
              reply += `\n🧠 *التشخيص:*\n${diagnosis.report.substring(0, 1500)}`;
              if (diagnosis.fixes?.length > 0) {
                reply += `\n\n🔧 *الإصلاحات المقترحة (${diagnosis.fixes.length}):*\n`;
                diagnosis.fixes.slice(0, 5).forEach((f: any) => {
                  reply += `\n📄 ${f.file || "?"}: ${(f.description || "").substring(0, 80)}`;
                });
              }
              await safeSend(chatId, reply.substring(0, 4000), {
                reply_markup: { inline_keyboard: [
                  [{ text: "🔧 إصلاح آخر", callback_data: "exec:fix_page" }, { text: "🚀 تنفيذ شامل", callback_data: "exec:auto" }],
                  [{ text: "🏠 القائمة", callback_data: "bridge:main" }],
                ]},
              });
            } catch (e: any) {
              await bot.sendMessage(chatId, `❌ خطأ: ${e.message?.substring(0, 300)}`);
            }
          })();
          return;
        }

        // ── Mind Map ──
        if (bs.mode === "mindmap") {
          await bot.sendMessage(chatId, "⏳ 🗺️ جاري إنشاء الخريطة الذهنية...");
          bs.mode = undefined;
          try {
            const { callPowerAI } = await import("../hayo/providers.js");
            const result = await callPowerAI(
              `أنت خبير في الخرائط الذهنية. أنشئ خريطة ذهنية منظمة ومفصلة بالعربية.
استخدم هذا التنسيق بالضبط:
🎯 المحور الرئيسي: [الموضوع]

📌 الفرع 1: [اسم]
  ├── نقطة فرعية
  ├── نقطة فرعية
  └── نقطة فرعية

📌 الفرع 2: [اسم]
  ├── نقطة فرعية
  └── نقطة فرعية

[كرر لـ 5-7 فروع رئيسية]

💡 الخلاصة: [ملاحظة ختامية]`,
              `أنشئ خريطة ذهنية شاملة حول: ${text}`, 3000
            );
            await safeSend(chatId, `🗺️ *خريطة ذهنية: ${text.substring(0, 40)}*\n\n${result.content}`, {
              reply_markup: { inline_keyboard: [[{ text: "🗺️ موضوع جديد", callback_data: "bridge:mindmap" }, { text: "🏠 القائمة", callback_data: "bridge:main" }]] },
            });
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          return;
        }

        // ── OSINT ──
        if (bs.mode === "osint") {
          await bot.sendMessage(chatId, `⏳ 🔍 OSINT يحلل الهدف: "${text.substring(0, 50)}"...`);
          bs.mode = undefined;
          try {
            const { callPowerAI } = await import("../hayo/providers.js");
            const result = await callPowerAI(
              `أنت محلل OSINT (استخبارات المصادر المفتوحة) خبير. قدّم تحليلاً شاملاً لأي هدف بناءً على المعلومات العامة المتاحة.

اشمل دائماً:
🎯 **ملف الهدف**: معلومات أساسية
🔗 **الروابط الرقمية**: مواقع، شبكات اجتماعية متوقعة
📊 **التحليل**: أنماط، سلوك، معلومات مهنية
⚠️ **نقاط الاهتمام**: أي معلومات لافتة
🔒 **ملاحظة**: هذا للأغراض التعليمية والمشروعة فقط

أجب بالعربية بشكل مفصل ومنظم.`,
              `هدف OSINT للتحليل: ${text}`, 4000
            );
            await safeSend(chatId, `🔍 *تحليل OSINT: ${text.substring(0, 40)}*\n\n${result.content}`, {
              reply_markup: { inline_keyboard: [[{ text: "🔍 هدف جديد", callback_data: "bridge:osint" }, { text: "🏠 القائمة", callback_data: "bridge:main" }]] },
            });
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          return;
        }

        // ── Reverse Engineering ──
        if (bs.mode === "reverse") {
          await bot.sendMessage(chatId, "⏳ 🔬 جاري تحليل الكود بـ Claude Opus...");
          bs.mode = undefined;
          try {
            const { callProvider } = await import("../hayo/providers.js");
            const systemPrompt = `أنت خبير هندسة عكسية وأمن معلومات. حلّل الكود أو الطلب بعمق واشمل:
🔬 **ما يفعله الكود**: شرح مبسط وتقني
🏗️ **البنية والمعمارية**: الأنماط المستخدمة
⚠️ **الثغرات والمخاطر**: أي مشاكل أمنية أو تقنية
🔧 **التحسينات المقترحة**: كيف يمكن تحسينه
💡 **الخلاصة**: النقاط الرئيسية

أجب بالعربية مع أمثلة كود إن لزم.`;
            const result = await callProvider("claude", systemPrompt, `تحليل: ${text}`, 5000);
            await safeSend(chatId, `🔬 *تحليل الهندسة العكسية:*\n\n${result.content}`, {
              reply_markup: { inline_keyboard: [[{ text: "🔬 تحليل آخر", callback_data: "bridge:reverse" }, { text: "🏠 القائمة", callback_data: "bridge:main" }]] },
            });
          } catch (e: any) { await bot.sendMessage(chatId, `❌ ${e.message}`); }
          return;
        }
      }

      // Default: show main menu
      await bot.sendMessage(chatId, "🏠 اختر قسم من القائمة:", { reply_markup: mainMenuKeyboard() });
    } catch {}
  });

  if (useWebhook && webhookUrl) {
    // Webhook mode — app.ts handles setWebhook registration externally
    console.log(`[TelegramBot] ✅ Bot started in WEBHOOK mode — owner only (ID: ${ownerChatId})`);
  } else {
    // Polling mode (development)
    bot.on("polling_error", (err) => {
      console.warn("[TelegramBot] Polling error (suppressed):", (err as any).message?.slice(0, 100));
    });
    console.log(`[TelegramBot] ✅ Bot started in POLLING mode — owner only (ID: ${ownerChatId})`);
  }

  // Host the auto-signal scanners on the trading bot; but if no trading bot is
  // configured (TELEGRAM_BOT_TOKEN unset), fall back to the bridge bot so the
  // owner's existing bot still delivers automatic signals. Without this, _botRef
  // stayed null for a bridge-only setup, so neither startup nor the web-UI toggle
  // (setConvergenceConfig) could ever start the scanner → no auto signals.
  const tradingConfigured = !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_BOT_TOKEN.trim());
  if (botRole === "trading" || (botRole === "bridge" && !tradingConfigured)) {
    _botRef = bot;
    _ownerRef = ownerChatId;
    // Restore the owner's saved settings first, then start the scanners with them.
    void (async () => {
      await loadPersistedBotSettings();
      if (convergenceConfig.enabled) {
        console.log(`[Convergence] Auto-starting convergence scanner on ${botRole} bot (interval: ${convergenceConfig.intervalMinutes}min)`);
        restartConvergenceScanner(bot, ownerChatId);
      }
      if (autoConfig.enabled) {
        console.log(`[AutoSignal] Auto-starting signal scanner on ${botRole} bot`);
        restartAutoScanner(bot, ownerChatId, lastSignalTimeLocal);
      }
    })();
  }

  return bot;
}


