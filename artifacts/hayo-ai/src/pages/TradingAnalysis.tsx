/**
 * Trading Analysis — Live Forex/Gold market analysis with 3 AI models (Claude Opus 4, Gemini Pro, DeepSeek)
 * Route: /war-room
 * Features: Manual analysis, Quick Scan (auto-signals with 1-min refresh), Economic News Filter, Telegram send
 */

import { useState, useRef, useEffect, useCallback } from "react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import { getLoginUrl } from "@/const";
import { Button } from "@/components/ui/button";
import { Link } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import {
  TrendingUp, TrendingDown, Minus, Home, Loader2, BarChart3,
  RefreshCw, Shield, AlertTriangle, ChevronDown, ChevronUp,
  Activity, Target, StopCircle, Zap, Trophy, Send,
  Newspaper, Scan, CheckCircle2, XCircle, Clock, ToggleLeft, ToggleRight,
  Crosshair, Radio, Brain,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import LanguageSwitcher from "@/components/LanguageSwitcher";
import { createChart, CandlestickSeries, LineStyle, type IChartApi } from "lightweight-charts";

// ─── Types ────────────────────────────────────────────────────────────
interface AnalysisResult {
  provider: string;
  providerName: string;
  icon: string;
  color: string;
  signal: "BUY" | "SELL" | "HOLD";
  confidence: number;
  reasoning: string;
  entryZone: string;
  stopLoss: string;
  takeProfit: string;
  risk: "LOW" | "MEDIUM" | "HIGH";
  duration: number;
  available: boolean;
  error: string | null;
  /** Server-side verification gates (same as the Telegram bot): the model's raw
   *  side was overridden to HOLD because it contradicted the technical evidence,
   *  hit a hard gate (news/volatility/session/trend), or gave incoherent levels. */
  gated?: boolean;
  gateReasons?: string[];
  originalSignal?: "BUY" | "SELL" | "HOLD";
}

interface StrategySignal {
  id: string;
  name: string;
  signal: "BUY" | "SELL" | "NEUTRAL";
  strength: number;
  desc: string;
  emoji: string;
}

interface FilterResult {
  id: string;
  name: string;
  passed: boolean;
  allowsBuy: boolean;
  allowsSell: boolean;
  desc: string;
  emoji: string;
}

interface EconomicNewsItem {
  date: string;
  time: string;
  currency: string;
  title: string;
  impact: "High" | "Medium" | "Low";
  forecast: string;
  previous: string;
  actual: string;
}

interface TradingData {
  pair: string;
  timeframe: string;
  currentPrice: number;
  priceSource?: string;
  dataSource?: string;
  dataQuality?: { flatShare: number; staleMin: number; usable: boolean; note: string } | null;
  lastCandleTime?: string;
  analyzedAt?: number;
  candles?: Array<{ time: number; open: number; high: number; low: number; close: number }>;
  indicators: {
    rsi: number;
    sma20: number;
    sma50: number;
    sma200: number | null;
    macd: { macd: number; signal: number; histogram: number };
    bb: { upper: number; lower: number; middle: number };
    atr: number;
    stoch?: { k: number; d: number };
    williamsR?: number;
    adx?: { adx: number; pdi: number; mdi: number };
    pivots?: { pivot: number; r1: number; r2: number; s1: number; s2: number };
  };
  strategySignals: StrategySignal[];
  filterResults: FilterResult[];
  economicNews?: EconomicNewsItem[];
  newsRisk?: {
    nextHighImpact: EconomicNewsItem | null;
    minutesUntil: number | null;
    dangerZone: boolean;
    cautionZone: boolean;
    label: string;
  };
  htf?: {
    interval: string;
    trend: string;
    bias: "BUY" | "SELL" | "NEUTRAL";
    note: string;
  };
  /** The platform's final technical decision (server tech-decision.ts — same as the bot). */
  decision?: {
    direction: "BUY" | "SELL" | "HOLD";
    source: "calibrated" | "agreement";
    value: number;
    valueLabel: string;
    /** calibrated: measured out-of-sample mean R per trade after spread */
    expectancyR: number | null;
    /** forex stop / target in ATR multiples from the entry */
    levels: { slAtr: number; tpAtr: number; rr: number; maxBars: number; atr: number | null; measured: boolean };
    levelsLabel: string;
    calibrated: { profile: string; dir: "BUY" | "SELL" | "HOLD"; ev: number; oos: { trades: number; wr: number; meanR: number; loR: number } }[];
    families: { id: string; name: string; lean: 1 | -1 | 0; text: string }[];
    blockers: string[];
    summary: string;
  } | null;
  /** Desk-style professional report (server pro-analysis.ts). */
  proReport?: ProReport | null;
  /** Descriptive market reading (server market-reading.ts): MTF statistical S/R + extremes. Never a signal. */
  marketReading?: MarketReadingData | null;
  technicalVerdict?: {
    direction: "BUY" | "SELL" | "HOLD";
    lean?: "BUY" | "SELL" | "NEUTRAL";   // weighted technical side before the gates
    score: number;
    confidence: number;
    agreement?: number;
    reasons: string[];
    gates?: string[];                    // facts that forbid any trade now
    blockers?: string[];
  };
  results: AnalysisResult[];
  /** Combined vote across the 3 AI models (after gates), and whether it agrees
   *  with the platform's technical decision. */
  aiConsensus?: {
    label: "BUY" | "SELL" | "HOLD" | "SPLIT";
    votes: number; answered: number; avgConf: number;
    buys: number; sells: number; holds: number;
    matchesTech: boolean; enoughModels: boolean; note: string;
  };
}

// ─── Currency Pairs & Timeframes ──────────────────────────────────────
const PAIRS = [
  { id: "EURUSD", label: "EUR/USD", flag: "🇪🇺🇺🇸", tv: "FX:EURUSD", desc: "اليورو / الدولار" },
  { id: "USDJPY", label: "USD/JPY", flag: "🇺🇸🇯🇵", tv: "FX:USDJPY", desc: "الدولار / الين" },
  { id: "GBPUSD", label: "GBP/USD", flag: "🇬🇧🇺🇸", tv: "FX:GBPUSD", desc: "الإسترليني / الدولار" },
  { id: "GBPJPY", label: "GBP/JPY", flag: "🇬🇧🇯🇵", tv: "FX:GBPJPY", desc: "الإسترليني / الين" },
  { id: "USDCHF", label: "USD/CHF", flag: "🇺🇸🇨🇭", tv: "FX:USDCHF", desc: "الدولار / الفرنك" },
  { id: "AUDUSD", label: "AUD/USD", flag: "🇦🇺🇺🇸", tv: "FX:AUDUSD", desc: "الأسترالي / الدولار" },
  { id: "NZDUSD", label: "NZD/USD", flag: "🇳🇿🇺🇸", tv: "FX:NZDUSD", desc: "النيوزيلندي / الدولار" },
  { id: "USDCAD", label: "USD/CAD", flag: "🇺🇸🇨🇦", tv: "FX:USDCAD", desc: "الدولار / الكندي" },
  { id: "EURGBP", label: "EUR/GBP", flag: "🇪🇺🇬🇧", tv: "FX:EURGBP", desc: "اليورو / الإسترليني" },
  { id: "EURJPY", label: "EUR/JPY", flag: "🇪🇺🇯🇵", tv: "FX:EURJPY", desc: "اليورو / الين" },
  { id: "EURCHF", label: "EUR/CHF", flag: "🇪🇺🇨🇭", tv: "FX:EURCHF", desc: "اليورو / الفرنك" },
  { id: "AUDCAD", label: "AUD/CAD", flag: "🇦🇺🇨🇦", tv: "FX:AUDCAD", desc: "الأسترالي / الكندي" },
  { id: "XAUUSD", label: "XAU/USD", flag: "🥇", tv: "TVC:GOLD", desc: "الذهب / الدولار" },
  { id: "XAGUSD", label: "XAG/USD", flag: "🥈", tv: "TVC:SILVER", desc: "الفضة / الدولار" },
  { id: "BTCUSD", label: "BTC/USD", flag: "₿", tv: "BINANCE:BTCUSDT", desc: "البيتكوين / الدولار" },
  { id: "ETHUSD", label: "ETH/USD", flag: "⟠", tv: "BINANCE:ETHUSDT", desc: "الإيثريوم / الدولار" },
  { id: "USOIL", label: "US Oil", flag: "🛢️", tv: "TVC:USOIL", desc: "النفط الأمريكي" },
  { id: "US30", label: "US30/DJI", flag: "🏛️", tv: "CAPITALCOM:US30", desc: "مؤشر داو جونز" },
];

const TIMEFRAMES = [
  { id: "1min",  label: "1M",  icon: "⚡", tv: "1"  },
  { id: "5min",  label: "5M",  icon: "🕐", tv: "5"  },
  { id: "15min", label: "15M", icon: "🕒", tv: "15" },
  { id: "30min", label: "30M", icon: "🕧", tv: "30" },
  { id: "1h",    label: "1H",  icon: "⏰", tv: "60" },
  { id: "4h",    label: "4H",  icon: "🕓", tv: "240" },
  { id: "1day",  label: "1D",  icon: "📅", tv: "D" },
];

const TF_ICON: Record<string, string> = {
  "1min": "⚡", "5min": "🕐", "15min": "🕒", "30min": "🕧", "1h": "⏰", "4h": "🕓", "1day": "📅",
};
const TF_LABEL: Record<string, string> = {
  "1min": "1M", "5min": "5M", "15min": "15M", "30min": "30M", "1h": "1H", "4h": "4H", "1day": "1D",
};

// 3 AI Providers: Claude Opus 4, Gemini Pro, DeepSeek
const PROVIDER_ORDER = ["claude", "geminiPro", "deepseek"];

// ─── Quick Scan Panel with Auto-Refresh ───────────────────────────────
function QuickScanPanel({ onSelectPair }: { onSelectPair: (pair: string, tf: string) => void }) {
  const [scanTf, setScanTf]         = useState("15min");
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [countdown, setCountdown]   = useState(60);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const scanMut = trpc.tradingAnalysis.quickScan.useMutation({
    onSuccess: (data) => {
      const high = data.highQuality;
      if (high.length > 0) {
        toast.success(`🎯 ${high.length} إشارة عالية الجودة اكتُشفت!`);
      }
    },
    onError: (err) => toast.error(`خطأ في الفحص: ${err.message}`),
  });

  const runScan = useCallback(() => {
    setCountdown(60);
    scanMut.mutate({ timeframe: scanTf as any });
  }, [scanTf]);

  // Auto-refresh every 60 seconds
  useEffect(() => {
    if (autoRefresh) {
      runScan();
      timerRef.current = setInterval(runScan, 60000);
      countdownRef.current = setInterval(() => {
        setCountdown(prev => (prev <= 1 ? 60 : prev - 1));
      }, 1000);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
      timerRef.current = null;
      countdownRef.current = null;
      setCountdown(60);
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
  }, [autoRefresh, scanTf]);

  // Re-run if timeframe changes while auto-refresh is on
  useEffect(() => {
    if (autoRefresh) {
      if (timerRef.current) clearInterval(timerRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
      runScan();
      timerRef.current = setInterval(runScan, 60000);
      countdownRef.current = setInterval(() => {
        setCountdown(prev => (prev <= 1 ? 60 : prev - 1));
      }, 1000);
    }
  }, [scanTf]);

  const QUALITY_COLORS = {
    HIGH:   "border-emerald-500/40 bg-emerald-500/8",
    MEDIUM: "border-amber-500/35 bg-amber-500/8",
    LOW:    "border-white/10 bg-white/3",
  };

  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
      className="rounded-2xl border border-violet-500/25 bg-violet-500/5 backdrop-blur p-4 space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-2">
          <Scan className="w-4 h-4 text-violet-400" />
          <span className="font-bold text-sm text-white">الفحص التلقائي</span>
          <span className="text-xs text-white/40">(بدون نقاط)</span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Timeframe */}
          <select
            value={scanTf}
            onChange={e => setScanTf(e.target.value)}
            className="text-xs bg-white/10 border border-white/20 rounded-lg px-2 py-1.5 text-white/80"
          >
            {TIMEFRAMES.map(tf => (
              <option key={tf.id} value={tf.id}>{tf.icon} {tf.label}</option>
            ))}
          </select>

          {/* Auto-refresh toggle */}
          <button
            onClick={() => setAutoRefresh(!autoRefresh)}
            className={`flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border transition-all ${
              autoRefresh
                ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-400"
                : "bg-white/5 border-white/15 text-white/50 hover:bg-white/10"
            }`}
          >
            {autoRefresh
              ? <ToggleRight className="w-3.5 h-3.5" />
              : <ToggleLeft  className="w-3.5 h-3.5" />
            }
            تلقائي
          </button>

          {/* Countdown */}
          {autoRefresh && (
            <div className="flex items-center gap-1 text-xs text-emerald-400 font-mono">
              <Clock className="w-3 h-3" />
              {countdown}s
            </div>
          )}

          {/* Manual scan */}
          <Button
            size="sm"
            onClick={runScan}
            disabled={scanMut.isPending}
            className="gap-1.5 bg-violet-600 hover:bg-violet-700 text-white text-xs"
          >
            {scanMut.isPending
              ? <><Loader2 className="w-3 h-3 animate-spin" /> فحص...</>
              : <><Scan className="w-3 h-3" /> فحص الكل</>
            }
          </Button>
        </div>
      </div>

      {/* Auto-refresh status bar */}
      {autoRefresh && (
        <div className="w-full bg-white/10 rounded-full h-1 overflow-hidden">
          <motion.div
            className="h-full bg-emerald-500"
            initial={{ width: "100%" }}
            animate={{ width: `${(countdown / 60) * 100}%` }}
            transition={{ duration: 1, ease: "linear" }}
          />
        </div>
      )}

      {/* Results grid */}
      {scanMut.data && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
            {scanMut.data.signals.map((sig) => (
              <button
                key={sig.pair}
                onClick={() => {
                  if (sig.signal !== "NEUTRAL") onSelectPair(sig.pair, sig.timeframe);
                }}
                disabled={sig.signal === "NEUTRAL"}
                className={`rounded-xl border p-3 text-right transition-all ${
                  QUALITY_COLORS[sig.quality as keyof typeof QUALITY_COLORS] || QUALITY_COLORS.LOW
                } ${sig.signal !== "NEUTRAL" ? "cursor-pointer hover:scale-[1.02]" : "cursor-default opacity-50"}`}
              >
                <div className="flex items-center justify-between mb-1.5">
                  <span>{sig.flag}</span>
                  <div className="flex items-center gap-1">
                    <span className="text-[10px] text-white/40 font-mono">
                      {TF_ICON[sig.timeframe] ?? "⏱"}{TF_LABEL[sig.timeframe] ?? sig.timeframe}
                    </span>
                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${
                      sig.signal === "BUY"  ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" :
                      sig.signal === "SELL" ? "bg-red-500/20 text-red-400 border-red-500/30" :
                      "bg-white/8 text-white/40 border-white/10"
                    }`}>
                      {sig.signal === "BUY" ? "شراء" : sig.signal === "SELL" ? "بيع" : "محايد"}
                    </span>
                  </div>
                </div>
                <div className="text-xs font-bold text-white/90">{sig.pair.replace(/(.{3})(.{3})/, "$1/$2")}</div>
                <div className="text-[10px] text-white/45 mt-0.5">
                  RSI {sig.rsi} | {Math.max(sig.buySigs, sig.sellSigs)}/{sig.buySigs + sig.sellSigs} استراتيجية
                </div>
                {sig.quality === "HIGH" && (
                  <div className="mt-1.5 text-[10px] text-emerald-400 flex items-center gap-1">
                    <CheckCircle2 className="w-2.5 h-2.5" /> اضغط للتحليل الكامل
                  </div>
                )}
              </button>
            ))}
          </div>

          {scanMut.data.highQuality.length > 0 && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-400">
              🎯 {scanMut.data.highQuality.length} إشارة عالية الجودة — اضغط على البطاقة للتحليل الكامل بـ AI
            </div>
          )}

          {scanMut.data.aiSummary && scanMut.data.aiSummary.length > 0 && (
            <div className="p-3 rounded-xl bg-violet-500/10 border border-violet-500/20 space-y-2">
              <div className="text-xs font-bold text-violet-400 flex items-center gap-1.5">
                <Brain className="w-3.5 h-3.5" /> تقييم AI سريع للإشارات العالية
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {scanMut.data.aiSummary.map((ai: any) => (
                  <div key={ai.provider} className="rounded-lg bg-white/5 border border-white/10 p-2.5">
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs font-bold text-white/80">{ai.icon} {ai.providerName}</span>
                      <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full ${
                        ai.signal === "BUY" ? "bg-emerald-500/20 text-emerald-400" :
                        ai.signal === "SELL" ? "bg-red-500/20 text-red-400" :
                        "bg-amber-500/20 text-amber-400"
                      }`}>
                        {ai.signal} {ai.confidence}%
                      </span>
                    </div>
                    <div className="text-[10px] text-white/50 leading-relaxed">{ai.reasoning}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="text-[10px] text-white/30 text-center">
            آخر فحص: {new Date(scanMut.data.scannedAt).toLocaleTimeString("ar-SA")}
            {autoRefresh && " · تجديد تلقائي كل دقيقة"}
          </div>
        </div>
      )}

      {!scanMut.data && !scanMut.isPending && (
        <div className="text-xs text-white/40 text-center py-2">
          اضغط "فحص الكل" أو فعّل التحديث التلقائي (كل دقيقة) لمراقبة الأزواق الـ5
        </div>
      )}
    </motion.div>
  );
}

// ─── Convergence Panel (التطابق) ──────────────────────────────────────
function ConvergencePanel({ onSelectPair }: { onSelectPair: (pair: string, tf: string) => void }) {
  const INTERVALS = [1, 2, 3, 5, 7, 10, 15];
  // Reconfiguring the global scanner is owner-only (enforced server-side too).
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const statusQuery = trpc.tradingAnalysis.convergenceStatus.useQuery(undefined, { refetchInterval: 15000 });
  const toggleMut = trpc.tradingAnalysis.convergenceToggle.useMutation({ onSuccess: () => statusQuery.refetch() });
  const setIntMut = trpc.tradingAnalysis.convergenceSetInterval.useMutation({ onSuccess: () => statusQuery.refetch() });
  const scanNowMut = trpc.tradingAnalysis.convergenceScanNow.useMutation({
    onSuccess: (data) => {
      statusQuery.refetch();
      if (data.signals.length > 0) toast.success(`تم العثور على ${data.signals.length} إشارة تطابق!`);
      else toast("لم يُعثر على تطابق حالياً");
    },
    onError: (err) => toast.error(`خطأ: ${err.message}`),
  });

  const config = statusQuery.data?.config;
  const signals = statusQuery.data?.signals || [];
  const [expanded, setExpanded] = useState(true);

  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
      className="rounded-2xl border border-amber-500/25 bg-amber-500/5 backdrop-blur p-4 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-2">
          <Crosshair className="w-4 h-4 text-amber-400" />
          <span className="font-bold text-sm text-white">نظام التطابق</span>
          <span className="text-xs text-white/40">(3 فريمات × {9} أزواج)</span>
          {config?.enabled && (
            <span className="flex items-center gap-1 text-[10px] text-emerald-400">
              <Radio className="w-3 h-3 animate-pulse" /> مباشر
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {isAdmin && (<>
          <select
            value={config?.intervalMinutes || 3}
            onChange={e => setIntMut.mutate({ intervalMinutes: parseInt(e.target.value) })}
            className="text-xs bg-white/10 border border-white/20 rounded-lg px-2 py-1.5 text-white/80"
          >
            {INTERVALS.map(m => (
              <option key={m} value={m}>{m} دقيقة</option>
            ))}
          </select>

          <button
            onClick={() => config && toggleMut.mutate({ enabled: !config.enabled })}
            className={`flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border transition-all ${
              config?.enabled
                ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-400"
                : "bg-white/5 border-white/15 text-white/50 hover:bg-white/10"
            }`}
          >
            {config?.enabled
              ? <ToggleRight className="w-3.5 h-3.5" />
              : <ToggleLeft className="w-3.5 h-3.5" />
            }
            {config?.enabled ? "مفعّل" : "معطّل"}
          </button>

          <Button
            size="sm"
            onClick={() => scanNowMut.mutate()}
            disabled={scanNowMut.isPending}
            className="gap-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs"
          >
            {scanNowMut.isPending
              ? <><Loader2 className="w-3 h-3 animate-spin" /> فحص...</>
              : <><Crosshair className="w-3 h-3" /> فحص فوري</>
            }
          </Button>
          </>)}

          <button onClick={() => setExpanded(!expanded)} className="text-white/40 hover:text-white/70">
            {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>
      </div>

      <div className="text-[10px] text-white/40">
        يفحص تطابق اتجاه <b>1م + 5م + 15م</b> لكل زوج — عند التطابق يؤكّد بـ AI ثم يُرسل إشارة تلقائياً للبوت + هنا
      </div>

      <AnimatePresence>
        {expanded && signals.length > 0 && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
            className="space-y-3">
            <div className="text-xs text-amber-400 font-bold flex items-center gap-1.5">
              <Trophy className="w-3.5 h-3.5" />
              آخر إشارات التطابق ({signals.length})
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-[400px] overflow-y-auto pr-1">
              {signals.slice(0, 12).map((sig: any, idx: number) => (
                <motion.button
                  key={`${sig.pair}-${sig.timestamp}`}
                  initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
                  transition={{ delay: idx * 0.05 }}
                  onClick={() => onSelectPair(sig.pair, "15min")}
                  className={`rounded-xl border p-3 text-right transition-all hover:scale-[1.02] cursor-pointer ${
                    sig.direction === "BUY"
                      ? "border-emerald-500/40 bg-emerald-500/8"
                      : "border-red-500/40 bg-red-500/8"
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-lg">{sig.flag}</span>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                      sig.direction === "BUY"
                        ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30"
                        : "bg-red-500/20 text-red-400 border-red-500/30"
                    }`}>
                      {sig.direction === "BUY" ? "شراء قوية" : "بيع قوي"}
                    </span>
                  </div>
                  <div className="text-xs font-bold text-white/90 mb-1">
                    {sig.pair.replace(/(.{3})(.{3})/, "$1/$2")}
                  </div>
                  <div className="text-[10px] text-white/60 mb-2">
                    السعر: {sig.price} | توافق: {sig.avgPct}%
                  </div>

                  <div className="space-y-1 mb-2">
                    {sig.tfDetails?.map((tf: any) => (
                      <div key={tf.tf} className="flex items-center justify-between text-[10px]">
                        <span className="text-white/50 font-mono">{tf.tf}</span>
                        <span className={tf.direction === "BUY" ? "text-emerald-400" : "text-red-400"}>
                          {tf.direction === "BUY" ? "🟢" : "🔴"} {tf.pct}% ({tf.buys}↑ {tf.sells}↓)
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="flex items-center justify-between text-[10px] border-t border-white/10 pt-1.5">
                    <span className="text-white/40">
                      AI: {sig.aiModels}/{sig.totalModels} | {sig.aiConfidence}%
                    </span>
                    <span className="text-white/30">
                      {new Date(sig.timestamp).toLocaleTimeString("ar-SA", { hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </div>

                  {sig.newsWarnings?.length > 0 && (
                    <div className="mt-1.5 text-[10px] text-red-400 flex items-center gap-1">
                      <AlertTriangle className="w-2.5 h-2.5" /> تحذير أخبار
                    </div>
                  )}
                </motion.button>
              ))}
            </div>
          </motion.div>
        )}

        {expanded && signals.length === 0 && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}
            className="text-xs text-white/40 text-center py-3">
            {config?.enabled
              ? "جاري المراقبة... ستظهر الإشارات عند اكتشاف تطابق"
              : "فعّل التطابق أو اضغط 'فحص فوري' للبدء"
            }
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

// ─── Economic News Filter Card (inline with analysis) ─────────────────
function NewsFilterCard({ news }: { news: EconomicNewsItem[] }) {
  const [expanded, setExpanded] = useState(false);
  const now = new Date();
  const upcomingHigh = news.filter(e => {
    if (!e.date || !e.time) return false;
    try {
      const t = new Date(e.date + " " + (e.time || "").replace("am", " AM").replace("pm", " PM"));
      const diffHours = (t.getTime() - now.getTime()) / 3600000;
      return e.impact === "High" && diffHours >= -1 && diffHours <= 3;
    } catch { return false; }
  });
  const passed = upcomingHigh.length === 0;

  return (
    <motion.div
      initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }}
      className={`rounded-xl border p-3.5 flex flex-col gap-2 ${
        passed ? "border-emerald-500/25 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className={`w-8 h-8 rounded-full flex items-center justify-center text-base ${
            passed ? "bg-emerald-500/20" : "bg-red-500/20"
          }`}>
            📰
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-white/90">فلتر الأخبار</span>
              <span className={`text-xs ${passed ? "text-emerald-400" : "text-red-400"}`}>
                {passed ? "✅" : "⚠️"}
              </span>
            </div>
            <p className="text-xs text-white/55">
              {passed
                ? news.length === 0
                  ? "لا توجد أخبار عالية التأثير هذا الأسبوع"
                  : "لا توجد أخبار عالية التأثير خلال 3 ساعات القادمة"
                : `⚠️ ${upcomingHigh.length} خبر عالي التأثير خلال 3 ساعات — ارفع المخاطرة`
              }
            </p>
          </div>
        </div>
        {news.length > 0 && (
          <button onClick={() => setExpanded(!expanded)} className="text-white/30 hover:text-white/60 transition-colors">
            {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        )}
      </div>

      {/* Filter status pills */}
      <div className="flex gap-1.5">
        <span className={`text-xs px-1.5 py-0.5 rounded ${
          passed ? "bg-emerald-500/20 text-emerald-400" : "bg-white/5 text-white/25 line-through"
        }`}>شراء</span>
        <span className={`text-xs px-1.5 py-0.5 rounded ${
          passed ? "bg-red-500/20 text-red-400" : "bg-white/5 text-white/25 line-through"
        }`}>بيع</span>
      </div>

      <AnimatePresence>
        {expanded && news.length > 0 && (
          <motion.div initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} className="overflow-hidden">
            <div className="space-y-1.5 pt-1 border-t border-white/10">
              {news.slice(0, 5).map((item, i) => (
                <div key={i} className="flex items-center gap-2 text-xs">
                  <span>{item.impact === "High" ? "🔴" : "🟡"}</span>
                  <span className="font-bold text-white/70 shrink-0">{item.currency}</span>
                  <span className="text-white/60 truncate">{item.title}</span>
                  <span className="text-white/35 shrink-0">{item.date} {item.time}</span>
                </div>
              ))}
              {news.length > 5 && (
                <div className="text-[10px] text-white/30">+{news.length - 5} أحداث أخرى</div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

// ─── Strategy Panel ────────────────────────────────────────────────────
function StrategyPanel({ signals }: { signals: StrategySignal[] }) {
  const buys     = signals.filter(s => s.signal === "BUY").length;
  const sells    = signals.filter(s => s.signal === "SELL").length;
  const neutrals = signals.filter(s => s.signal === "NEUTRAL").length;
  const consensus: "BUY" | "SELL" | "HOLD" = buys > sells ? "BUY" : sells > buys ? "SELL" : "HOLD";
  const nonNeutral = signals.filter(s => s.signal !== "NEUTRAL");
  const avgStr   = nonNeutral.length ? Math.round(nonNeutral.reduce((a, s) => a + s.strength, 0) / nonNeutral.length) : 0;

  return (
    <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }}
      className="rounded-2xl border border-white/10 bg-white/5 backdrop-blur p-5 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-2">
          <Target className="w-5 h-5 text-violet-400" />
          <h3 className="font-bold text-base text-white">إشارات الاستراتيجيات</h3>
          <span className="text-xs text-white/40">(16 استراتيجية)</span>
        </div>
        <div className="flex items-center gap-2 text-sm flex-wrap">
          <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 font-medium">{buys} شراء</span>
          <span className="px-2 py-0.5 rounded-full bg-red-500/20 text-red-400 border border-red-500/30 font-medium">{sells} بيع</span>
          <span className="px-2 py-0.5 rounded-full bg-white/10 text-white/60 border border-white/10 font-medium">{neutrals} محايد</span>
          {nonNeutral.length > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-violet-500/20 text-violet-300 border border-violet-500/30 font-medium">قوة {avgStr}%</span>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3">
        <span className="text-xs text-white/50 shrink-0">هابط</span>
        <div className="flex-1 h-2 bg-white/10 rounded-full overflow-hidden flex">
          <motion.div initial={{ width: 0 }} animate={{ width: `${sells / signals.length * 100}%` }}
            transition={{ duration: 0.8 }} className="h-full bg-red-500 rounded-l-full" />
          <motion.div initial={{ width: 0 }} animate={{ width: `${neutrals / signals.length * 100}%` }}
            transition={{ duration: 0.8, delay: 0.1 }} className="h-full bg-white/20" />
          <motion.div initial={{ width: 0 }} animate={{ width: `${buys / signals.length * 100}%` }}
            transition={{ duration: 0.8, delay: 0.2 }} className="h-full bg-emerald-500 rounded-r-full" />
        </div>
        <span className="text-xs text-white/50 shrink-0">صاعد</span>
        <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
          consensus === "BUY" ? "bg-emerald-500/20 text-emerald-400" :
          consensus === "SELL" ? "bg-red-500/20 text-red-400" :
          "bg-amber-500/20 text-amber-400"
        }`}>
          {consensus === "BUY" ? "أغلبية بسيطة: شراء" : consensus === "SELL" ? "أغلبية بسيطة: بيع" : "أغلبية بسيطة: محايد"}
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
        {signals.map((s, i) => (
          <motion.div key={s.id} initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
            transition={{ delay: i * 0.04 + 0.15 }}
            className={`rounded-xl border p-3 space-y-2 ${
              s.signal === "BUY"  ? "border-emerald-500/30 bg-emerald-500/5" :
              s.signal === "SELL" ? "border-red-500/30 bg-red-500/5" :
              "border-white/10 bg-white/3"
            }`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="text-base">{s.emoji}</span>
                <span className="text-xs font-semibold text-white/90">{s.name}</span>
              </div>
              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${
                s.signal === "BUY"  ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" :
                s.signal === "SELL" ? "bg-red-500/20 text-red-400 border-red-500/30" :
                "bg-white/10 text-white/50 border-white/10"
              }`}>
                {s.signal === "BUY" ? "🟢" : s.signal === "SELL" ? "🔴" : "🟡"}
                {s.signal === "BUY" ? " شراء" : s.signal === "SELL" ? " بيع" : " محايد"}
              </span>
            </div>
            {s.signal !== "NEUTRAL" && (
              <div className="space-y-1">
                <div className="flex justify-between text-[10px] text-white/40">
                  <span>قوة</span>
                  <span className="font-medium text-white/70">{s.strength}%</span>
                </div>
                <div className="w-full bg-white/10 rounded-full h-1 overflow-hidden">
                  <motion.div initial={{ width: 0 }} animate={{ width: `${s.strength}%` }}
                    transition={{ duration: 0.6, delay: i * 0.04 + 0.2 }}
                    className={`h-full rounded-full ${s.signal === "BUY" ? "bg-emerald-500" : "bg-red-500"}`} />
                </div>
              </div>
            )}
            <p className="text-[10px] text-white/50 leading-relaxed">{s.desc}</p>
          </motion.div>
        ))}
      </div>
    </motion.div>
  );
}

// ─── Filter Panel (with economic news integrated) ─────────────────────
function FilterPanel({ filters, news }: { filters: FilterResult[]; news: EconomicNewsItem[] }) {
  const passed = filters.filter(f => f.passed).length;
  return (
    <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.2 }}
      className="rounded-2xl border border-white/10 bg-white/5 backdrop-blur p-5 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-2">
          <Shield className="w-5 h-5 text-blue-400" />
          <h3 className="font-bold text-base text-white">فلاتر التأكيد</h3>
          <span className="text-xs text-white/40">(4 فلاتر تقنية + فلتر الأخبار)</span>
        </div>
        <span className={`text-xs font-bold px-3 py-1 rounded-full border ${
          passed === filters.length ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" :
          passed >= 2 ? "bg-amber-500/20 text-amber-400 border-amber-500/30" :
          "bg-red-500/20 text-red-400 border-red-500/30"
        }`}>
          {passed}/{filters.length} فلاتر تقنية
        </span>
      </div>

      {/* Technical filters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {filters.map((f, i) => (
          <motion.div key={f.id} initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }}
            transition={{ delay: i * 0.07 + 0.25 }}
            className={`rounded-xl border p-3.5 flex items-start gap-3 ${
              f.passed ? "border-emerald-500/25 bg-emerald-500/5" : "border-amber-500/25 bg-amber-500/5"
            }`}>
            <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 text-base ${
              f.passed ? "bg-emerald-500/20" : "bg-amber-500/20"
            }`}>
              {f.emoji}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-sm font-semibold text-white/90">{f.name}</span>
                <span className={`text-xs ${f.passed ? "text-emerald-400" : "text-amber-400"}`}>
                  {f.passed ? "✅" : "⚠️"}
                </span>
              </div>
              <p className="text-xs text-white/55 leading-relaxed">{f.desc}</p>
              {(f.allowsBuy !== f.allowsSell) && (
                <div className="flex gap-1.5 mt-2">
                  <span className={`text-xs px-1.5 py-0.5 rounded ${f.allowsBuy ? "bg-emerald-500/20 text-emerald-400" : "bg-white/5 text-white/25 line-through"}`}>شراء</span>
                  <span className={`text-xs px-1.5 py-0.5 rounded ${f.allowsSell ? "bg-red-500/20 text-red-400" : "bg-white/5 text-white/25 line-through"}`}>بيع</span>
                </div>
              )}
            </div>
          </motion.div>
        ))}

        {/* Economic News as a filter card — integrated here */}
        <NewsFilterCard news={news} />
      </div>
    </motion.div>
  );
}

// ─── Signal Badge ─────────────────────────────────────────────────────
function SignalBadge({ signal, size = "md" }: { signal: "BUY" | "SELL" | "HOLD"; size?: "sm" | "md" | "lg" }) {
  const config = {
    BUY:  { color: "bg-emerald-500/20 text-emerald-400 border-emerald-500/40", icon: <TrendingUp  className={size === "lg" ? "w-5 h-5" : "w-3.5 h-3.5"} />, label: "شراء" },
    SELL: { color: "bg-red-500/20    text-red-400    border-red-500/40",    icon: <TrendingDown className={size === "lg" ? "w-5 h-5" : "w-3.5 h-3.5"} />, label: "بيع"   },
    HOLD: { color: "bg-amber-500/20  text-amber-400  border-amber-500/40",  icon: <Minus        className={size === "lg" ? "w-5 h-5" : "w-3.5 h-3.5"} />, label: "انتظار" },
  }[signal];
  const sizes = { sm: "text-xs px-2 py-0.5 gap-1", md: "text-sm px-2.5 py-1 gap-1.5", lg: "text-base px-4 py-2 gap-2 font-bold" };
  return (
    <span className={`inline-flex items-center rounded-full border font-medium ${config.color} ${sizes[size]}`}>
      {config.icon} {config.label}
    </span>
  );
}

// ─── Confidence Bar ───────────────────────────────────────────────────
function ConfidenceBar({ value, signal }: { value: number; signal: "BUY" | "SELL" | "HOLD" }) {
  const color = signal === "BUY" ? "bg-emerald-500" : signal === "SELL" ? "bg-red-500" : "bg-amber-500";
  return (
    <div className="w-full bg-secondary rounded-full h-1.5 overflow-hidden">
      <motion.div
        initial={{ width: 0 }}
        animate={{ width: `${value}%` }}
        transition={{ duration: 0.8, ease: "easeOut" }}
        className={`h-full rounded-full ${color}`}
      />
    </div>
  );
}

// ─── AI Model Card ────────────────────────────────────────────────────
function ModelCard({ provider, result, isLoading }: {
  provider: string;
  result?: AnalysisResult;
  isLoading: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const PLACEHOLDERS: Record<string, { name: string; icon: string; color: string }> = {
    claude:    { name: "Claude Opus",   icon: "🟣", color: "#7C3AED" },
    gpt4:      { name: "Claude Haiku",  icon: "🟡", color: "#F59E0B" },
    gemini:    { name: "Gemini 2.5 Flash", icon: "🔵", color: "#3B82F6" },
    geminiPro: { name: "Gemini 2.5 Pro",   icon: "💎", color: "#06B6D4" },
    deepseek:  { name: "DeepSeek R1",   icon: "⚡", color: "#F59E0B" },
  };
  const ph = PLACEHOLDERS[provider] ?? PLACEHOLDERS.claude;
  const name = result?.providerName || ph.name;
  const icon = result?.icon || ph.icon;
  const color = result?.color || ph.color;
  const isAvailable = result ? result.available !== false : true;
  const hasError = result !== undefined && !isAvailable;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="bg-card border border-border rounded-2xl p-4 flex flex-col gap-3"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-xl flex items-center justify-center text-base"
            style={{ background: `${color}20`, border: `1px solid ${color}40` }}>
            {icon}
          </div>
          <div>
            <div className="font-bold text-sm">{name}</div>
            {result && !isLoading && (
              <div className="text-xs text-muted-foreground">
                {(result.duration / 1000).toFixed(1)}s
              </div>
            )}
          </div>
        </div>
        {isLoading ? (
          <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
        ) : hasError ? (
          <span className="text-xs text-red-400 flex items-center gap-1">
            <AlertTriangle className="w-3.5 h-3.5" /> غير متاح
          </span>
        ) : result ? (
          <SignalBadge signal={result.signal} size="md" />
        ) : null}
      </div>

      {isLoading && (
        <div className="space-y-2">
          {[70, 50, 90].map((w, i) => (
            <div key={i} className="h-3 bg-secondary rounded animate-pulse" style={{ width: `${w}%` }} />
          ))}
        </div>
      )}

      {hasError && !isLoading && (
        <div className="text-xs text-muted-foreground bg-secondary/50 rounded-xl p-3 flex items-start gap-2">
          <XCircle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-red-400" />
          <span>النموذج غير متاح حالياً.</span>
        </div>
      )}

      {result && isAvailable && !isLoading && (
        <div className="space-y-3">
          {result.gated && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-300 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <Shield className="w-3.5 h-3.5" />
                قُيّد إلى انتظار — رأي النموذج كان{" "}
                {result.originalSignal === "BUY" ? "شراء" : result.originalSignal === "SELL" ? "بيع" : "—"}
              </div>
              <ul className="list-disc pr-4 space-y-0.5 text-amber-200/80">
                {(result.gateReasons ?? []).map((g, i) => <li key={i}>{g}</li>)}
              </ul>
              <div className="text-[10px] text-amber-200/50">AI يؤكّد التحليل الفني ولا يفتح صفقة تخالفه (نفس قاعدة البوت).</div>
            </div>
          )}
          <div className="space-y-1">
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>مستوى الثقة</span>
              <span className="font-medium text-foreground">{result.confidence}%</span>
            </div>
            <ConfidenceBar value={result.confidence} signal={result.signal} />
          </div>

          <div className="flex items-center gap-2 text-xs">
            <Shield className="w-3 h-3 text-muted-foreground" />
            <span className="text-muted-foreground">المخاطرة:</span>
            <span className={result.risk === "LOW" ? "text-emerald-400" : result.risk === "HIGH" ? "text-red-400" : "text-amber-400"}>
              {result.risk === "LOW" ? "منخفضة" : result.risk === "HIGH" ? "عالية" : "متوسطة"}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2 text-xs">
            <div className="bg-secondary/60 rounded-lg p-2 text-center">
              <div className="text-muted-foreground mb-0.5 flex items-center justify-center gap-1">
                <Target className="w-2.5 h-2.5" /> دخول
              </div>
              <div className="font-mono font-medium text-foreground truncate">{result.entryZone}</div>
            </div>
            <div className="bg-red-500/10 rounded-lg p-2 text-center">
              <div className="text-muted-foreground mb-0.5 flex items-center justify-center gap-1">
                <StopCircle className="w-2.5 h-2.5 text-red-400" /> وقف
              </div>
              <div className="font-mono font-medium text-red-400 truncate">{result.stopLoss}</div>
            </div>
            <div className="bg-emerald-500/10 rounded-lg p-2 text-center">
              <div className="text-muted-foreground mb-0.5 flex items-center justify-center gap-1">
                <TrendingUp className="w-2.5 h-2.5 text-emerald-400" /> هدف
              </div>
              <div className="font-mono font-medium text-emerald-400 truncate">{result.takeProfit}</div>
            </div>
          </div>

          <button
            onClick={() => setExpanded(!expanded)}
            className="w-full text-left text-xs text-muted-foreground hover:text-foreground transition-colors flex items-center gap-1"
          >
            {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            {expanded ? "إخفاء التحليل" : "عرض التحليل"}
          </button>
          <AnimatePresence>
            {expanded && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                className="overflow-hidden"
              >
                <div className="text-xs text-muted-foreground bg-secondary/40 rounded-xl p-3 leading-relaxed">
                  {result.reasoning}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </motion.div>
  );
}

// ─── Final AI decision (same rules as the Telegram bot) ────────────────
// The answer most models agree on — a tie is NOT a consensus, at least 2
// models must answer, and the AI only CONFIRMS the technical analysis: it is
// held if it contradicts the technical side or a filter gate forbids trading.
function aiFinalDecision(results: AnalysisResult[], tv?: TradingData["technicalVerdict"], dec?: TradingData["decision"], pro?: ProReport | null) {
  const available = results.filter(r => r.available && !r.error);
  const buys  = available.filter(r => r.signal === "BUY").length;
  const sells = available.filter(r => r.signal === "SELL").length;
  const holds = available.filter(r => r.signal === "HOLD").length;
  const top = Math.max(buys, sells, holds);
  const leaders = (["BUY", "SELL", "HOLD"] as const).filter((k, i) => [buys, sells, holds][i] === top);
  let decision: "BUY" | "SELL" | "HOLD" = available.length === 0 || leaders.length > 1 ? "HOLD" : leaders[0];
  let note = available.length > 0 && leaders.length > 1 ? "تعادل في الأصوات — لا توافق" : "";
  const voters = available.filter(r => r.signal === decision);
  const avgConf = voters.length ? Math.round(voters.reduce((s, r) => s + r.confidence, 0) / voters.length) : 0;
  if (decision !== "HOLD" && available.length < 2) { note = "نموذج واحد فقط أجاب — التوافق يحتاج نموذجين على الأقل"; decision = "HOLD"; }
  if (pro) {
    // The professional report decides; the AI models confirm it or veto it.
    const want = pro.plan.action === "WAIT" ? null : pro.plan.action;
    if (!want) { if (decision !== "HOLD") note = "خطة التقرير الفني: انتظار — AI لا يفتح صفقة وحده"; return { available, buys, sells, holds, decision: "HOLD" as const, note, avgConf }; }
    const agree = available.filter(r => r.signal === want).length;
    if (available.length < 2) return { available, buys, sells, holds, decision: "HOLD" as const, note: "يلزم نموذجان على الأقل لتأكيد الخطة", avgConf };
    if (agree * 2 < available.length) return { available, buys, sells, holds, decision: "HOLD" as const, note: `AI لم يؤكد خطة التقرير (${agree}/${available.length} يؤيد ${want === "BUY" ? "الشراء" : "البيع"})`, avgConf };
    return { available, buys, sells, holds, decision: want, note: `AI يؤكد خطة التقرير (${agree}/${available.length})`, avgConf };
  }
  if (dec?.source === "calibrated") {
    // A calibrated model decides; the AI can only confirm it or veto it.
    if (dec.direction === "HOLD") { if (decision !== "HOLD") note = "النموذج المُعايَر: لا دخول — AI لا يستطيع فتح صفقة وحده"; decision = "HOLD"; }
    else if (decision !== dec.direction) { if (available.length) note = `AI لم يؤكد قرار النموذج المُعايَر (${dec.direction === "BUY" ? "شراء" : "بيع"}) — رفض`; decision = "HOLD"; }
    return { available, buys, sells, holds, decision, note, avgConf };
  }
  if (decision !== "HOLD" && tv?.lean && tv.lean !== decision) {
    note = tv.lean === "NEUTRAL" ? "AI بلا تأكيد من التحليل الفني" : `AI يخالف التحليل الفني (${tv.lean === "BUY" ? "شراء" : "بيع"} ${tv.agreement ?? ""}%)`;
    decision = "HOLD";
  } else if (decision !== "HOLD" && tv?.gates?.length) { note = tv.gates[0]; decision = "HOLD"; }
  return { available, buys, sells, holds, decision, note, avgConf };
}

const fmtR = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}R`;
const priceDecimals = (pair: string) => pair === "BTCUSD" ? 1 : pair === "XAUUSD" ? 2 : pair === "XAGUSD" ? 3 : pair.includes("JPY") ? 3 : pair === "US30" || pair === "USOIL" ? 2 : 5;
/** Forex stop / target prices of the decision at the current price (null on HOLD or without ATR). */
function fxLevels(dec: TradingData["decision"], price: number): { sl: number; tp: number } | null {
  if (!dec || dec.direction === "HOLD" || !dec.levels?.atr || !(price > 0)) return null;
  const k = dec.direction === "BUY" ? 1 : -1, a = dec.levels.atr;
  return { sl: price - k * dec.levels.slAtr * a, tp: price + k * dec.levels.tpAtr * a };
}

interface ProLevel { price: number; kinds: string[]; strength: 1 | 2 | 3; distAtr: number }
interface ProReport {
  pair: string; tf: string; price: number; atr: number; decimals: number;
  bias: { dir: "BUY" | "SELL" | "NEUTRAL"; score: number; label: string };
  timeframes: { tf: string; role?: string; trend: 1 | -1 | 0; trendLabel: string; strength: string; ema: string; structure: string; rsi: number; adx: number; macd: string; note: string }[];
  structure: { event: string; lastHigh: number | null; lastLow: number | null; phase: string };
  momentum: { rsi: number; rsiZone: string; macd: string; divergence: string | null };
  volatility: { atr: number; atrPct: number; regime: string; adr: number | null; todayRange: number | null; adrUsedPct: number | null };
  resistances: ProLevel[]; supports: ProLevel[];
  trendlines?: { kind: "support" | "resistance"; tf: string; now: number; touches: number; broken: boolean; brokeBarsAgo: number | null; distAtr: number; label: string }[];
  plan: { action: "BUY" | "SELL" | "WAIT"; entryType: string; pending?: boolean; entryLabel: string; entryFrom: number | null; entryTo: number | null; sl: number | null;
    tps: { price: number; rr: number; label: string }[]; invalidation: string; grade: "A" | "B" | "C" | "—"; confluence: number; pros: string[]; cons: string[]; blockers: string[] };
  primary: { dir: "BUY" | "SELL"; title: string; trigger: string; targets: string; invalidation: string } | null;
  alternative: { dir: "BUY" | "SELL"; title: string; trigger: string; targets: string; invalidation: string } | null;
  risks: string[];
  summary: string;
}

/** The decision's stop / first-two targets for the risk calculator (pro report first). */
function proLevels(r?: ProReport | null): { sl: number; tp: number } | null {
  if (!r || r.plan.action === "WAIT" || r.plan.sl === null || !r.plan.tps.length) return null;
  return { sl: r.plan.sl, tp: (r.plan.tps[1] ?? r.plan.tps[0]).price };
}

interface MarketReadingData {
  tfs: [string, string, string];
  levels: { tf: string; price: number; side: "support" | "resistance"; tier: "A" | "B"; z: number; touches: number; distAtr: number }[];
  nearestSupport: MarketReadingData["levels"][number] | null;
  nearestResistance: MarketReadingData["levels"][number] | null;
  atLevel: MarketReadingData["levels"][number] | null;
  trendByTf: { tf: string; trend: "UP" | "DOWN" | "RANGE" | "?" }[];
  extremes: { id: string; label: string; value: string; state: "oversold" | "overbought" | null }[];
  extremeBias: "oversold" | "overbought" | "mixed" | "none";
  summary: string[];
  evidenceNote: string;
}

/** Descriptive market reading — statistical S/R levels on 3 timeframes + extreme-value panel. No BUY/SELL. */
function MarketReadingCard({ r, decimals }: { r: MarketReadingData; decimals: number }) {
  const trendTxt = (t: string) => (t === "UP" ? "📈 صاعد" : t === "DOWN" ? "📉 هابط" : t === "RANGE" ? "↔️ عرضي" : "—");
  return (
    <details className="rounded-2xl border border-cyan-400/30 bg-gradient-to-b from-cyan-500/10 to-transparent p-4" open>
      <summary className="cursor-pointer font-bold text-sm text-white/90 flex flex-wrap items-center gap-2">
        <span>📐 قراءة السوق — مستويات {r.tfs.join(" / ")} + القيم المتطرفة</span>
        <span className="text-[11px] font-normal px-2 py-0.5 rounded-lg bg-white/5 border border-white/10 text-white/60">وصفية — ليست إشارة</span>
      </summary>
      <div className="mt-3 space-y-3">
        <div className="flex flex-wrap gap-2 text-xs">
          {r.trendByTf.map(t => (
            <span key={t.tf} className="px-2 py-1 rounded-lg bg-white/5 border border-white/10">{t.tf}: {trendTxt(t.trend)}</span>
          ))}
        </div>
        {r.atLevel && (
          <p className="text-xs text-cyan-200">
            🎯 آخر شمعة تلامس {r.atLevel.side === "support" ? "دعم" : "مقاومة"} {r.atLevel.tf} درجة {r.atLevel.tier} عند {r.atLevel.price.toFixed(decimals)}
          </p>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-white/50">
              <tr><th className="text-right p-1">النوع</th><th className="text-right p-1">الإطار</th><th className="text-right p-1">السعر</th><th className="text-right p-1">الدرجة</th><th className="text-right p-1">z</th><th className="text-right p-1">لمسات</th><th className="text-right p-1">البعد (ATR)</th></tr>
            </thead>
            <tbody>
              {r.levels.length === 0 && <tr><td colSpan={7} className="p-2 text-white/50">لا مستويات ذات دلالة إحصائية قريبة من السعر</td></tr>}
              {r.levels.map((l, i) => (
                <tr key={i} className="border-t border-white/5">
                  <td className={`p-1 ${l.side === "resistance" ? "text-red-300" : "text-emerald-300"}`}>{l.side === "resistance" ? "مقاومة" : "دعم"}</td>
                  <td className="p-1">{l.tf}</td>
                  <td className="p-1 font-mono">{l.price.toFixed(decimals)}</td>
                  <td className="p-1"><span className={`px-1.5 rounded ${l.tier === "A" ? "bg-amber-400 text-black font-bold" : "bg-white/10"}`}>{l.tier}</span></td>
                  <td className="p-1">{l.z}</td>
                  <td className="p-1">{l.touches}</td>
                  <td className="p-1">{l.distAtr}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
          {r.extremes.map(e => (
            <div key={e.id} className={`text-xs flex justify-between gap-2 px-2 py-1 rounded-lg border ${e.state === "oversold" ? "border-emerald-400/40 bg-emerald-500/10" : e.state === "overbought" ? "border-red-400/40 bg-red-500/10" : "border-white/10 bg-white/5"}`}>
              <span className="text-white/70">{e.label}</span>
              <span className="font-mono">{e.value}{e.state ? (e.state === "oversold" ? " · تشبع بيعي" : " · تشبع شرائي") : ""}</span>
            </div>
          ))}
        </div>
        <p className="text-[11px] leading-relaxed text-white/55 bg-black/20 rounded-xl p-2">ℹ️ {r.evidenceNote}</p>
      </div>
    </details>
  );
}

function ProReportCard({ r }: { r: ProReport }) {
  const f = (v: number | null | undefined) => (v === null || v === undefined || !isFinite(v) ? "—" : v.toFixed(r.decimals));
  const dirColor = (d: string) => d === "BUY" ? "text-emerald-300" : d === "SELL" ? "text-red-300" : "text-amber-200";
  const act = r.plan.action;
  const gradeCls = r.plan.grade === "A" ? "bg-emerald-500 text-black" : r.plan.grade === "B" ? "bg-sky-500 text-black" : r.plan.grade === "C" ? "bg-amber-400 text-black" : "bg-white/15 text-white/70";
  const trendIcon = (t: number) => (t === 1 ? "📈" : t === -1 ? "📉" : "↔️");
  const stars = (n: number) => "★".repeat(n) + "☆".repeat(3 - n);
  return (
    <div className="rounded-2xl border border-indigo-400/30 bg-gradient-to-b from-indigo-500/10 to-transparent p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-lg">📑</span>
        <span className="font-bold text-sm text-white/90">🏁 القرار النهائي والتقرير الفني — {r.pair} · {r.tf}</span>
        <div className="flex-1" />
        <span className={`text-xs font-bold px-2 py-1 rounded-lg bg-white/5 border border-white/10 ${dirColor(r.bias.dir)}`}>التحيّز: {r.bias.label}</span>
        <span className={`text-sm font-black px-3 py-1 rounded-lg border ${act === "BUY" ? "bg-emerald-500/15 border-emerald-400/50 text-emerald-300" : act === "SELL" ? "bg-red-500/15 border-red-400/50 text-red-300" : "bg-amber-500/10 border-amber-400/40 text-amber-200"}`}>
          {act === "BUY" ? (r.plan.pending ? "🟢 شراء معلّق (Buy Stop)" : "🟢 شراء") : act === "SELL" ? (r.plan.pending ? "🔴 بيع معلّق (Sell Stop)" : "🔴 بيع") : "🟡 انتظار"}
        </span>
        {r.plan.grade !== "—" && <span className={`text-xs font-black px-2 py-1 rounded-lg ${gradeCls}`} title="تقييم الصفقة حسب تلاقي العوامل">تقييم {r.plan.grade}</span>}
        {r.plan.grade !== "—" && <span className="text-[11px] text-white/60">تلاقي {r.plan.confluence}%</span>}
      </div>

      {/* Executive summary */}
      <p className="text-sm leading-relaxed text-white/85 bg-black/20 rounded-xl p-3">{r.summary}</p>

      {r.plan.blockers.length > 0 && (
        <ul className="text-xs text-red-300 space-y-0.5">{r.plan.blockers.map((b, i) => <li key={i}>⛔ {b}</li>)}</ul>
      )}

      {/* Trade plan */}
      <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 space-y-2">
        <div className="text-[11px] uppercase tracking-wide text-white/50">خطة الصفقة</div>
        <div className="text-sm text-white/90">🎯 {r.plan.entryLabel}</div>
        {r.plan.sl !== null && r.plan.tps.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center">
            <div className="rounded-lg bg-white/5 border border-white/10 py-2">
              <div className="text-[10px] text-white/50">الدخول</div>
              <div className="text-sm font-bold tabular-nums text-white/90">{r.plan.entryFrom !== null && r.plan.entryTo !== null && Math.abs(r.plan.entryFrom - r.plan.entryTo) > 1e-12 ? `${f(Math.min(r.plan.entryFrom, r.plan.entryTo))}–${f(Math.max(r.plan.entryFrom, r.plan.entryTo))}` : f(r.plan.entryFrom)}</div>
            </div>
            <div className="rounded-lg bg-red-500/10 border border-red-500/30 py-2">
              <div className="text-[10px] text-white/50">وقف الخسارة</div>
              <div className="text-sm font-bold tabular-nums text-red-300">{f(r.plan.sl)}</div>
            </div>
            {r.plan.tps.map((t, i) => (
              <div key={i} className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 py-2" title={t.label}>
                <div className="text-[10px] text-white/50">TP{i + 1} · {t.rr.toFixed(1)}R</div>
                <div className="text-sm font-bold tabular-nums text-emerald-300">{f(t.price)}</div>
              </div>
            ))}
          </div>
        )}
        {r.plan.invalidation !== "—" && <div className="text-xs text-white/60">🚫 {r.plan.invalidation}</div>}
        {(r.plan.pros.length > 0 || r.plan.cons.length > 0) && (
          <div className="grid sm:grid-cols-2 gap-2 text-xs">
            <ul className="space-y-0.5 text-emerald-200/90">{r.plan.pros.map((x, i) => <li key={i}>✅ {x}</li>)}</ul>
            <ul className="space-y-0.5 text-amber-200/90">{r.plan.cons.map((x, i) => <li key={i}>⚠️ {x}</li>)}</ul>
          </div>
        )}
      </div>

      {/* Scenarios */}
      {(r.primary || r.alternative) && (
        <div className="grid sm:grid-cols-2 gap-2">
          {[r.primary, r.alternative].filter(Boolean).map((sc, i) => (
            <div key={i} className={`rounded-xl border p-3 text-xs space-y-1 ${sc!.dir === "BUY" ? "border-emerald-500/30 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5"}`}>
              <div className={`font-bold text-sm ${dirColor(sc!.dir)}`}>{i === 0 ? "①" : "②"} {sc!.title}</div>
              <div className="text-white/80">⚡ الشرط: {sc!.trigger}</div>
              <div className="text-white/80">🎯 الأهداف: {sc!.targets}</div>
              <div className="text-white/60">🚫 الإلغاء: {sc!.invalidation}</div>
            </div>
          ))}
        </div>
      )}

      {/* Multi-timeframe */}
      <div className="rounded-xl border border-white/10 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-white/5 text-white/50">
            <tr><th className="p-2 text-right">الإطار</th><th className="p-2 text-right">الاتجاه</th><th className="p-2 text-right">البنية</th><th className="p-2 text-right">المتوسطات</th><th className="p-2">RSI</th><th className="p-2">ADX</th><th className="p-2">MACD</th></tr>
          </thead>
          <tbody>
            {r.timeframes.map(t => (
              <tr key={t.tf} className="border-t border-white/5">
                <td className="p-2 font-bold text-white/90">{t.role ? <span className="text-[10px] text-white/50 me-1">{t.role}</span> : null}{t.tf}</td>
                <td className={`p-2 font-semibold ${t.trend === 1 ? "text-emerald-300" : t.trend === -1 ? "text-red-300" : "text-white/60"}`}>{trendIcon(t.trend)} {t.trendLabel} · {t.strength}</td>
                <td className="p-2 text-white/70">{t.structure}</td>
                <td className="p-2 text-white/60">{t.ema}</td>
                <td className="p-2 text-center tabular-nums">{t.rsi.toFixed(0)}</td>
                <td className="p-2 text-center tabular-nums">{t.adx.toFixed(0)}</td>
                <td className={`p-2 text-center ${t.macd === "صاعد" ? "text-emerald-300" : t.macd === "هابط" ? "text-red-300" : "text-white/60"}`}>{t.macd}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Levels ladder + context */}
      <div className="grid sm:grid-cols-2 gap-3">
        <div className="rounded-xl border border-white/10 p-3 text-xs space-y-1">
          <div className="text-[11px] uppercase tracking-wide text-white/50 mb-1">المستويات الرئيسية</div>
          {r.resistances.slice().reverse().map((l, i) => (
            <div key={`r${i}`} className="flex items-center gap-2"><span className="text-red-300 tabular-nums font-semibold w-20">{f(l.price)}</span><span className="text-amber-300/80">{stars(l.strength)}</span><span className="text-white/60 truncate">مقاومة — {l.kinds.join("، ")}</span><span className="ms-auto text-white/40 tabular-nums">{l.distAtr.toFixed(1)} ATR</span></div>
          ))}
          <div className="flex items-center gap-2 border-y border-white/15 py-1 my-1"><span className="text-white tabular-nums font-black w-20">{f(r.price)}</span><span className="text-white/70">◀ السعر الحالي</span></div>
          {r.supports.map((l, i) => (
            <div key={`s${i}`} className="flex items-center gap-2"><span className="text-emerald-300 tabular-nums font-semibold w-20">{f(l.price)}</span><span className="text-amber-300/80">{stars(l.strength)}</span><span className="text-white/60 truncate">دعم — {l.kinds.join("، ")}</span><span className="ms-auto text-white/40 tabular-nums">{l.distAtr.toFixed(1)} ATR</span></div>
          ))}
        </div>
        <div className="rounded-xl border border-white/10 p-3 text-xs space-y-1.5">
          <div className="text-[11px] uppercase tracking-wide text-white/50 mb-1">البنية والزخم والتقلب</div>
          <div>🏗️ <b className="text-white/85">المرحلة:</b> <span className="text-white/70">{r.structure.phase}</span></div>
          <div>🔀 <b className="text-white/85">البنية:</b> <span className="text-white/70">{r.structure.event}</span></div>
          <div>📶 <b className="text-white/85">الزخم:</b> <span className="text-white/70">RSI {r.momentum.rsi.toFixed(0)} ({r.momentum.rsiZone})، MACD {r.momentum.macd}</span></div>
          {r.momentum.divergence && <div className="text-amber-200">⚠️ {r.momentum.divergence}</div>}
          {(r.trendlines ?? []).map((tl, i) => (
            <div key={`tl${i}`}>📐 <b className="text-white/85">{tl.label}:</b> <span className="text-white/70 tabular-nums">{f(tl.now)} ({tl.touches} لمسات{tl.broken ? (tl.brokeBarsAgo ? `، كُسر قبل ${tl.brokeBarsAgo} شمعة` : "، كُسر على الشمعة الأخيرة") : ""})</span></div>
          ))}
          <div>🌊 <b className="text-white/85">التقلب:</b> <span className="text-white/70">{r.volatility.regime} — ATR {f(r.volatility.atr)}{r.volatility.adrUsedPct !== null ? ` — قطع ${r.volatility.adrUsedPct}% من مداه اليومي` : ""}</span></div>
          {r.risks.map((x, i) => <div key={i} className="text-amber-200">⚠️ {x}</div>)}
        </div>
      </div>

      <div className="text-[10px] text-white/40">التقييم A/B/C يعكس تلاقي العوامل الفنية على الأطر الزمنية، وليس احتمال ربح مضموناً. التزم بوقف الخسارة وبمخاطرة 1–2% من الرصيد.</div>
    </div>
  );
}

// ─── Consensus Banner ─────────────────────────────────────────────────
function ConsensusBanner({ results, news, verdict, decision, pro }: { results: AnalysisResult[]; news: EconomicNewsItem[]; verdict?: TradingData["technicalVerdict"]; decision?: TradingData["decision"]; pro?: ProReport | null }) {
  const { available, buys, sells, holds, decision: dominant, note, avgConf } = aiFinalDecision(results, verdict, decision, pro);
  const down = results.filter(r => !r.available || r.error);
  if (available.length === 0) {
    // Every model failed: say so plainly instead of showing nothing.
    return (
      <div className="rounded-2xl border border-amber-500/50 bg-amber-500/10 p-4 text-sm">
        <div className="font-bold text-amber-300 mb-1">⚠️ الذكاء الاصطناعي غير متاح الآن — القرار أدناه فني فقط</div>
        <ul className="text-xs text-white/70 space-y-0.5">
          {down.map(r => <li key={r.provider}>• {r.providerName}: {(r.error || r.reasoning || "لا رد").slice(0, 120)}</li>)}
        </ul>
      </div>
    );
  }

  // Check for high-impact news warning
  const now = new Date();
  const hasUrgentNews = news.some(e => {
    if (!e.date || !e.time) return false;
    try {
      const t = new Date(e.date + " " + (e.time || "").replace("am", " AM").replace("pm", " PM"));
      const diffH = (t.getTime() - now.getTime()) / 3600000;
      return e.impact === "High" && diffH >= -0.5 && diffH <= 2;
    } catch { return false; }
  });

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      className="bg-card border border-border rounded-2xl p-5 flex flex-col sm:flex-row items-center justify-between gap-4"
    >
      <div className="flex items-center gap-4 flex-wrap justify-center sm:justify-start">
        <div className="text-center">
          <div className="text-xs text-muted-foreground mb-2">مراجعة الذكاء الاصطناعي (تأكيد أو رفض فقط)</div>
          <SignalBadge signal={dominant} size="lg" />
          {note && <div className="mt-1 text-[11px] text-amber-400 max-w-[220px]">⛔ {note}</div>}
        </div>
        <div className="h-12 w-px bg-border hidden sm:block" />
        <div className="flex gap-4 text-sm">
          <div className="text-center">
            <div className="text-emerald-400 font-bold text-lg">{buys}</div>
            <div className="text-muted-foreground text-xs">شراء</div>
          </div>
          <div className="text-center">
            <div className="text-red-400 font-bold text-lg">{sells}</div>
            <div className="text-muted-foreground text-xs">بيع</div>
          </div>
          <div className="text-center">
            <div className="text-amber-400 font-bold text-lg">{holds}</div>
            <div className="text-muted-foreground text-xs">انتظار</div>
          </div>
        </div>
      </div>

      <div className="text-center sm:text-right">
        <div className="text-xs text-muted-foreground mb-1">اقتناع النماذج (ليست نسبة فوز)</div>
        <div className="text-2xl font-bold">{avgConf}%</div>
        <div className="flex items-center gap-1 text-xs text-muted-foreground mt-1">
          <Trophy className="w-3 h-3 text-amber-400" />
          {available.length}/{results.length} نماذج
        </div>
        {down.length > 0 && (
          <div className="mt-1 text-[11px] text-amber-400 max-w-[260px]">
            {down.map(r => <div key={r.provider}>⚠️ {r.providerName}: {(r.error || r.reasoning || "لا رد").slice(0, 80)}</div>)}
          </div>
        )}
        {hasUrgentNews && (
          <div className="mt-2 text-xs text-red-400 flex items-center gap-1">
            <Newspaper className="w-3 h-3" /> خبر عالي التأثير قريب — تحذير
          </div>
        )}
      </div>
    </motion.div>
  );
}

// ─── Indicators Panel ─────────────────────────────────────────────────
function IndicatorsPanel({ data }: { data: TradingData }) {
  const { indicators, currentPrice, pair } = data;
  const decimals = pair === "BTCUSD" ? 1 : pair === "XAUUSD" ? 2 : pair === "XAGUSD" ? 3 : pair.includes("JPY") ? 3 : 5;
  const rsiColor = indicators.rsi > 70 ? "text-red-400" : indicators.rsi < 30 ? "text-emerald-400" : "text-amber-400";
  const rsiLabel = indicators.rsi > 70 ? "ذروة شراء" : indicators.rsi < 30 ? "ذروة بيع" : "محايد";

  const stoch = (indicators as any).stoch;
  const williamsR = (indicators as any).williamsR;
  const adx = (indicators as any).adx;
  const pivots = (indicators as any).pivots;

  const items = [
    { label: "السعر الحالي", value: currentPrice.toFixed(decimals), highlight: true },
    ...(data.dataSource ? [{
      label: "مصدر البيانات",
      value: `${data.dataSource}${data.lastCandleTime ? ` · ${String(data.lastCandleTime).slice(11, 16)} UTC` : ""}${data.dataQuality ? (data.dataQuality.usable ? " ✅" : ` ⛔ ${data.dataQuality.note}`) : ""}`,
      color: data.dataQuality && !data.dataQuality.usable ? "text-red-400" : "text-muted-foreground",
    }] : []),
    { label: "RSI (14)", value: `${indicators.rsi.toFixed(1)} — ${rsiLabel}`, color: rsiColor },
    { label: "SMA 20",   value: indicators.sma20.toFixed(decimals), color: currentPrice > indicators.sma20 ? "text-emerald-400" : "text-red-400" },
    { label: "SMA 50",   value: indicators.sma50.toFixed(decimals), color: currentPrice > indicators.sma50 ? "text-emerald-400" : "text-red-400" },
    ...(indicators.sma200 ? [{ label: "SMA 200", value: indicators.sma200.toFixed(decimals), color: currentPrice > indicators.sma200 ? "text-emerald-400" : "text-red-400" }] : []),
    { label: "MACD",      value: indicators.macd.macd.toFixed(5), color: indicators.macd.macd > 0 ? "text-emerald-400" : "text-red-400" },
    { label: "BB العلوي", value: indicators.bb.upper.toFixed(decimals) },
    { label: "BB السفلي", value: indicators.bb.lower.toFixed(decimals) },
    { label: "ATR (14)", value: indicators.atr.toFixed(decimals) },
    ...(stoch ? [{ label: "Stochastic", value: `%K=${stoch.k.toFixed(1)} %D=${stoch.d.toFixed(1)}`, color: stoch.k > 80 ? "text-red-400" : stoch.k < 20 ? "text-emerald-400" : "text-foreground" }] : []),
    ...(williamsR !== undefined ? [{ label: "Williams %R", value: williamsR.toFixed(1), color: williamsR > -20 ? "text-red-400" : williamsR < -80 ? "text-emerald-400" : "text-foreground" }] : []),
    ...(adx ? [{ label: "ADX", value: `${adx.adx.toFixed(1)} ${adx.adx > 25 ? "📈" : "➡️"}`, color: adx.adx > 25 ? "text-emerald-400" : "text-muted-foreground" }] : []),
    ...(pivots ? [
      { label: "Pivot", value: pivots.pivot.toFixed(decimals), color: currentPrice > pivots.pivot ? "text-emerald-400" : "text-red-400" },
      { label: "R1 / S1", value: `${pivots.r1.toFixed(decimals)} / ${pivots.s1.toFixed(decimals)}` },
    ] : []),
  ];

  return (
    <div className="bg-card border border-border rounded-2xl p-4 space-y-2">
      <div className="flex items-center gap-2 mb-3">
        <Activity className="w-4 h-4 text-primary" />
        <span className="font-bold text-sm">المؤشرات التقنية</span>
      </div>
      {items.map((item, i) => (
        <div key={i} className="flex items-center justify-between text-sm py-1 border-b border-border/40 last:border-0">
          <span className="text-muted-foreground">{item.label}</span>
          <span className={`font-mono font-medium ${item.color || "text-foreground"} ${item.highlight ? "text-base font-bold text-primary" : ""}`}>
            {item.value}
          </span>
        </div>
      ))}
    </div>
  );
}

// ─── Analysis-moment chart + live price sync ──────────────────────────
const pairDecimals = (pair: string) => pair === "BTCUSD" || pair === "ETHUSD" || pair === "US30" ? 1 : pair === "XAUUSD" ? 2 : pair === "XAGUSD" || pair === "USOIL" ? 3 : pair.includes("JPY") ? 3 : 5;
const pipSize = (pair: string) => pair.includes("JPY") ? 0.01 : pair === "XAUUSD" ? 0.1 : pair === "XAGUSD" || pair === "USOIL" ? 0.01 : pair === "BTCUSD" || pair === "ETHUSD" || pair === "US30" ? 1 : 0.0001;

/**
 * Draws the EXACT closed candles the analysis ran on (same feed, same moment)
 * with a line at the analysis price — so the chart and the numbers can never
 * disagree. TradingView stays one click away for live browsing.
 */
function AnalysisChart({ data }: { data: TradingData }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !data.candles?.length) return;
    const dec = pairDecimals(data.pair);
    let chart: IChartApi | null = createChart(el, {
      autoSize: true,
      layout: { background: { color: "#131722" }, textColor: "#d1d4dc" },
      grid: { vertLines: { color: "#1e2230" }, horzLines: { color: "#1e2230" } },
      timeScale: { timeVisible: true, secondsVisible: false },
      rightPriceScale: { borderColor: "#2a2e39" },
    });
    const series = chart.addSeries(CandlestickSeries, {
      upColor: "#26a69a", downColor: "#ef5350", borderVisible: false, wickUpColor: "#26a69a", wickDownColor: "#ef5350",
      priceFormat: { type: "price", precision: dec, minMove: Math.pow(10, -dec) },
    });
    series.setData(data.candles.map(c => ({ ...c, time: c.time as any })));
    series.createPriceLine({ price: data.currentPrice, color: "#f5c542", lineWidth: 2, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "سعر التحليل" });
    chart.timeScale().fitContent();
    return () => { chart?.remove(); chart = null; };
  }, [data]);
  if (!data.candles?.length) return <div className="p-6 text-center text-sm text-muted-foreground">لا توجد شموع لعرضها</div>;
  // Fixed-height box with the chart absolutely positioned inside: with autoSize
  // the canvas must never feed back into its container's height, otherwise
  // each resize grows the box a few pixels and the chart stretches forever.
  return (
    <div className="relative w-full h-[420px]">
      <div ref={ref} className="absolute inset-0" />
    </div>
  );
}

/** Price at the analysis moment vs. the live price NOW (same feed), with drift in pips. */
function LivePriceSync({ data }: { data: TradingData }) {
  const q = trpc.tradingAnalysis.livePrice.useQuery({ pair: data.pair as any }, { refetchInterval: 5000, refetchOnWindowFocus: true });
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(x => x + 1), 1000); return () => clearInterval(t); }, []);
  const dec = pairDecimals(data.pair);
  const live = q.data?.price ?? null;
  const ageSec = data.analyzedAt ? Math.max(0, Math.round((Date.now() - data.analyzedAt) / 1000)) : null;
  const drift = live !== null ? live - data.currentPrice : null;
  const pips = drift !== null ? drift / pipSize(data.pair) : null;
  const atr = data.indicators?.atr ?? 0;
  const moved = drift !== null && atr > 0 && Math.abs(drift) > 0.5 * atr;
  const age = ageSec === null ? "" : ageSec < 60 ? `${ageSec} ث` : `${Math.floor(ageSec / 60)} د ${ageSec % 60} ث`;
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5 text-xs border-b border-border ${moved ? "bg-red-500/10" : "bg-emerald-500/5"}`}>
      <span>🎯 سعر التحليل: <b className="font-mono">{data.currentPrice.toFixed(dec)}</b>{age && <span className="text-muted-foreground"> (منذ {age})</span>}</span>
      <span>📡 الآن: <b className="font-mono">{live !== null ? live.toFixed(dec) : "…"}</b>{q.data?.source && <span className="text-muted-foreground"> ({q.data.source})</span>}</span>
      {pips !== null && (
        <span className={moved ? "text-red-400 font-bold" : "text-emerald-400"}>
          فرق: {pips >= 0 ? "+" : ""}{pips.toFixed(1)} نقطة {moved ? "— ⚠️ السعر تحرك، أعد التحليل" : "✅ متطابق"}
        </span>
      )}
    </div>
  );
}

// ─── Risk / Position-Size Calculator ─────────────────────────────────
// Money-management tool: given account balance, risk %, entry and stop-loss,
// it computes the risk amount and the position size. Uses OANDA-style UNITS
// (what the owner's broker actually accepts) plus standard lots. Exact for
// USD-quoted instruments (EURUSD, XAUUSD, BTCUSD, indices…); for USD-base
// (USDJPY/USDCHF/USDCAD) it converts the quote at entry; crosses are labelled
// approximate. Pure client-side, no network.
function RiskCalculator({ pair, currentPrice, timeframe, direction, confidence, onLog, logging, suggested }: {
  pair: string; currentPrice: number; timeframe: string;
  /** the decision's stop / target (prefilled; editable) */
  suggested?: { sl: number; tp: number } | null;
  direction?: "BUY" | "SELL" | "HOLD";
  confidence?: number;
  onLog?: (p: { entry: number; stopLoss: number; takeProfit?: number }) => void;
  logging?: boolean;
}) {
  const dec = pair === "BTCUSD" ? 1 : pair === "XAUUSD" ? 2 : pair === "XAGUSD" ? 3 : pair.includes("JPY") ? 3 : pair === "US30" || pair === "USOIL" ? 2 : 5;
  const pipSize = pair.includes("JPY") ? 0.01 : pair === "XAUUSD" ? 0.1 : pair === "XAGUSD" ? 0.01 : pair === "BTCUSD" || pair === "US30" ? 1 : pair === "USOIL" ? 0.01 : 0.0001;
  const [balance, setBalance] = useState("1000");
  const [riskPct, setRiskPct] = useState("1");
  const [entry, setEntry] = useState(currentPrice.toFixed(dec));
  const [sl, setSl] = useState("");
  const [tp, setTp] = useState("");
  useEffect(() => { setEntry(currentPrice.toFixed(dec)); }, [currentPrice, dec]);
  useEffect(() => {
    if (suggested && isFinite(suggested.sl) && isFinite(suggested.tp)) { setSl(suggested.sl.toFixed(dec)); setTp(suggested.tp.toFixed(dec)); }
  }, [suggested?.sl, suggested?.tp, dec]);

  const bal = parseFloat(balance) || 0;
  const rp = parseFloat(riskPct) || 0;
  const e = parseFloat(entry) || 0;
  const s = parseFloat(sl) || 0;
  const t = parseFloat(tp) || 0;
  const riskAmount = bal * rp / 100;
  const slDist = e && s ? Math.abs(e - s) : 0;
  const slPips = slDist ? slDist / pipSize : 0;

  const quoteUSD = pair.endsWith("USD") || pair === "US30" || pair === "USOIL";
  const baseUSD = pair.startsWith("USD");
  const approx = !quoteUSD; // JPY-quote / crosses → converted at entry (approximate)
  // Units such that a full SL move loses exactly riskAmount (USD account).
  let units = 0;
  if (slDist > 0 && riskAmount > 0) {
    units = quoteUSD ? riskAmount / slDist : riskAmount * e / slDist;
  }
  const lots = units / 100000;
  const rr = slDist && t ? Math.abs(t - e) / slDist : 0;
  const rewardAmount = rr * riskAmount;

  const fld = "w-full bg-black/30 border border-white/15 rounded-lg px-3 py-2 text-sm text-white font-mono focus:border-emerald-400/60 outline-none";
  const lbl = "text-[11px] text-white/50 mb-1 block";

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex items-center gap-2 mb-3">
        <span className="text-lg">🧮</span>
        <span className="font-bold text-sm text-white/90">حاسبة حجم الصفقة والمخاطرة</span>
        <span className="text-[10px] text-white/40">({pair})</span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-3">
        <div><label className={lbl}>رصيد الحساب ($)</label><input className={fld} inputMode="decimal" value={balance} onChange={(ev) => setBalance(ev.target.value)} /></div>
        <div><label className={lbl}>المخاطرة (%)</label><input className={fld} inputMode="decimal" value={riskPct} onChange={(ev) => setRiskPct(ev.target.value)} /></div>
        <div><label className={lbl}>الدخول (Entry)</label><input className={fld} inputMode="decimal" value={entry} onChange={(ev) => setEntry(ev.target.value)} /></div>
        <div><label className={lbl}>وقف الخسارة (SL)</label><input className={fld} inputMode="decimal" value={sl} onChange={(ev) => setSl(ev.target.value)} placeholder="أدخل السعر" /></div>
        <div><label className={lbl}>الهدف (TP) — اختياري</label><input className={fld} inputMode="decimal" value={tp} onChange={(ev) => setTp(ev.target.value)} placeholder="اختياري" /></div>
      </div>
      {slDist > 0 && riskAmount > 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
          <div className="rounded-lg bg-red-500/10 border border-red-500/25 py-2">
            <div className="text-[10px] text-white/50">المبلغ المخاطَر به</div>
            <div className="text-sm font-bold text-red-300 tabular-nums">${riskAmount.toFixed(2)}</div>
          </div>
          <div className="rounded-lg bg-white/5 border border-white/15 py-2">
            <div className="text-[10px] text-white/50">مسافة الوقف</div>
            <div className="text-sm font-bold text-white/80 tabular-nums">{slPips.toFixed(0)} نقطة</div>
          </div>
          <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 py-2">
            <div className="text-[10px] text-white/50">الحجم (units){approx ? " ~" : ""}</div>
            <div className="text-sm font-bold text-emerald-300 tabular-nums">{Math.round(units).toLocaleString("en-US")}</div>
          </div>
          <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 py-2">
            <div className="text-[10px] text-white/50">اللوت (lots){approx ? " ~" : ""}</div>
            <div className="text-sm font-bold text-emerald-300 tabular-nums">{lots.toFixed(2)}</div>
          </div>
          {rr > 0 && (
            <>
              <div className="rounded-lg bg-white/5 border border-white/15 py-2">
                <div className="text-[10px] text-white/50">نسبة R:R</div>
                <div className="text-sm font-bold text-white/80 tabular-nums">1 : {rr.toFixed(2)}</div>
              </div>
              <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/25 py-2">
                <div className="text-[10px] text-white/50">الربح المتوقع</div>
                <div className="text-sm font-bold text-emerald-300 tabular-nums">${rewardAmount.toFixed(2)}</div>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="text-xs text-white/40 text-center py-2">أدخل رصيدك ووقف الخسارة لحساب الحجم المناسب.</div>
      )}
      {approx && slDist > 0 && (
        <div className="text-[10px] text-amber-300/70 mt-2">~ تقديري: هذا الزوج غير مسعّر بالدولار مباشرةً؛ التحويل عند سعر الدخول (دقيق لأزواج USD/XXX، تقريبي للأزواج المتقاطعة).</div>
      )}
      {onLog && (
        <div className="mt-3 pt-3 border-t border-white/10 flex items-center gap-2 flex-wrap">
          <button
            disabled={logging || !direction || direction === "HOLD" || !(slDist > 0)}
            onClick={() => onLog({ entry: e, stopLoss: s, takeProfit: t > 0 ? t : undefined })}
            className={`text-xs font-semibold px-3 py-2 rounded-lg transition-colors ${
              logging || !direction || direction === "HOLD" || !(slDist > 0)
                ? "bg-white/5 text-white/30 cursor-not-allowed"
                : direction === "BUY"
                ? "bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30"
                : "bg-red-500/20 text-red-300 hover:bg-red-500/30"
            }`}
          >
            📔 {logging ? "جارٍ الحفظ…" : `سجّل هذه الإشارة (${direction === "BUY" ? "شراء" : direction === "SELL" ? "بيع" : "—"})`}
          </button>
          <span className="text-[10px] text-white/40">
            {direction === "HOLD" || !direction
              ? "الحُكم الحالي «انتظار» — لا تُسجَّل"
              : !(slDist > 0)
              ? "أدخل وقف الخسارة أولاً"
              : "يُحفظ ويُقيَّم تلقائياً عند لمس الهدف أو الوقف"}
          </span>
        </div>
      )}
    </div>
  );
}

// ─── Signal Performance Journal Panel ────────────────────────────────
function JournalPanel() {
  const statsQ = trpc.tradingAnalysis.journalStats.useQuery(undefined, { refetchInterval: 60_000 });
  const listQ = trpc.tradingAnalysis.journalList.useQuery({ limit: 30 }, { refetchInterval: 60_000 });
  const evalMut = trpc.tradingAnalysis.journalEvaluateNow.useMutation({
    onSuccess: () => { statsQ.refetch(); listQ.refetch(); toast.success("تمّ تحديث نتائج الإشارات"); },
  });
  const s = statsQ.data as any;
  const list = (listQ.data as any[]) || [];
  const hasData = s && s.total > 0;

  const statusChip = (st: string) =>
    st === "win" ? <span className="text-emerald-400">✅ ربح</span>
    : st === "loss" ? <span className="text-red-400">❌ خسارة</span>
    : st === "expired" ? <span className="text-white/40">⌛ منتهية</span>
    : <span className="text-amber-400">⏳ مفتوحة</span>;

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <span className="text-lg">📔</span>
          <span className="font-bold text-sm text-white/90">سجلّ أداء الإشارات</span>
        </div>
        <button
          onClick={() => evalMut.mutate()}
          disabled={evalMut.isPending}
          className="text-[11px] px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/15 text-white/70 hover:bg-white/10 disabled:opacity-50"
        >
          {evalMut.isPending ? "…" : "🔄 تحديث النتائج"}
        </button>
      </div>

      {!hasData ? (
        <div className="text-xs text-white/40 text-center py-4">
          لا توجد إشارات مسجّلة بعد. استخدم زر «📔 سجّل هذه الإشارة» في الحاسبة أعلاه لبدء تتبّع أدائك.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
            <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/25 py-2 text-center">
              <div className="text-[10px] text-white/50">نسبة الربح</div>
              <div className="text-lg font-bold text-emerald-300 tabular-nums">{s.winRate}%</div>
              <div className="text-[9px] text-white/40">{s.wins}✅ / {s.losses}❌</div>
            </div>
            <div className="rounded-lg bg-white/5 border border-white/15 py-2 text-center">
              <div className="text-[10px] text-white/50">عامل الربح (PF)</div>
              <div className={`text-lg font-bold tabular-nums ${s.profitFactor >= 1 ? "text-emerald-300" : "text-red-300"}`}>{s.profitFactor >= 999 ? "∞" : s.profitFactor}</div>
            </div>
            <div className="rounded-lg bg-white/5 border border-white/15 py-2 text-center">
              <div className="text-[10px] text-white/50">متوسط R</div>
              <div className={`text-lg font-bold tabular-nums ${s.avgR >= 0 ? "text-emerald-300" : "text-red-300"}`}>{s.avgR > 0 ? "+" : ""}{s.avgR}R</div>
            </div>
            <div className="rounded-lg bg-white/5 border border-white/15 py-2 text-center">
              <div className="text-[10px] text-white/50">صافي R / مفتوحة</div>
              <div className={`text-lg font-bold tabular-nums ${s.totalR >= 0 ? "text-emerald-300" : "text-red-300"}`}>{s.totalR > 0 ? "+" : ""}{s.totalR}R</div>
              <div className="text-[9px] text-white/40">{s.open} مفتوحة</div>
            </div>
          </div>

          {Array.isArray(s.byPair) && s.byPair.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-3">
              {s.byPair.filter((p: any) => p.wins + p.losses > 0).map((p: any) => (
                <span key={p.pair} className="text-[10px] px-2 py-1 rounded-full bg-white/5 border border-white/10 text-white/60">
                  {p.pair}: <span className={p.winRate >= 50 ? "text-emerald-400" : "text-red-400"}>{p.winRate}%</span> ({p.wins}/{p.wins + p.losses})
                </span>
              ))}
            </div>
          )}

          <div className="max-h-64 overflow-y-auto space-y-1">
            {list.map((r: any) => (
              <div key={r.id} className="flex items-center justify-between gap-2 text-[11px] py-1.5 px-2 rounded-lg bg-black/20 border border-white/5">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`font-bold ${r.direction === "BUY" ? "text-emerald-400" : "text-red-400"}`}>{r.direction === "BUY" ? "▲" : "▼"}</span>
                  <span className="font-semibold text-white/80">{r.pair}</span>
                  <span className="text-white/40">{r.timeframe}</span>
                  <span className="text-white/40 font-mono truncate">@{Number(r.entry)}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {r.outcomeR != null && <span className={`font-mono ${Number(r.outcomeR) >= 0 ? "text-emerald-400" : "text-red-400"}`}>{Number(r.outcomeR) > 0 ? "+" : ""}{Number(r.outcomeR)}R</span>}
                  {statusChip(r.status)}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────
export default function TradingAnalysis() {
  const { isAuthenticated, loading: authLoading } = useAuth();
  const [selectedPair, setSelectedPair] = useState("EURUSD");
  const [selectedTf, setSelectedTf] = useState("15min");
  const [hasRun, setHasRun] = useState(false);
  const [tradingData, setTradingData] = useState<TradingData | null>(null);
  const [chartMode, setChartMode] = useState<"tv" | "analysis">("tv");
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const currentPair = PAIRS.find(p => p.id === selectedPair)!;
  const currentTf   = TIMEFRAMES.find(t => t.id === selectedTf)!;
  const tvSymbol    = encodeURIComponent(currentPair.tv);
  const chartUrl    = `https://www.tradingview.com/widgetembed/?frameElementId=hayo_chart&symbol=${tvSymbol}&interval=${currentTf.tv}&hidesidetoolbar=0&symboledit=0&saveimage=0&theme=dark&style=1&timezone=exchange&withdateranges=1&locale=ar&hide_legend=0`;

  // Telegram send
  const telegramMut = trpc.tradingAnalysis.sendToTelegram.useMutation({
    onSuccess: () => toast.success("تم إرسال التحليل لـ Telegram! ✅"),
    onError: (err) => toast.error(`فشل الإرسال: ${err.message}`),
  });

  // Auto-Signal: Multi-timeframe confluence
  // ─── Broker credentials live ONLY server-side (encrypted broker accounts).
  // Older builds kept the OANDA token in localStorage — wipe any leftovers.
  useEffect(() => {
    try {
      localStorage.removeItem("hayo-oanda-token");
      localStorage.removeItem("hayo-oanda-account");
      localStorage.removeItem("hayo-oanda-env");
    } catch { /* storage unavailable */ }
  }, []);

  // ─── Bridge: Saved Broker Accounts (auto-execute on real platforms) ──
  const brokerAccountsQ = trpc.broker.listAccounts.useQuery(undefined, { staleTime: 30_000 });
  const executeBrokerSignal = trpc.broker.executeSignal.useMutation({
    onSuccess: (r: any) => {
      if (r?.success) toast.success(`✅ تم تنفيذ الصفقة على المنصة (${r.platform})`);
      else if (r?.manualOnly) toast.info(r.message);
      else toast.error(`فشل التنفيذ: ${r?.error || r?.message || "غير معروف"}`);
    },
    onError: (err: any) => toast.error(`خطأ في الجسر: ${err.message}`),
  });

  const autoSignalMut = trpc.tradingAnalysis.autoSignal.useMutation({
    onSuccess: (data) => {
      if (data.signalsFound > 0) {
        toast.success(`🚨 ${data.signalsFound} إشارة تقاطع 3 فريمات — تم الإرسال لـ Telegram!`);

        // Bridge auto-execute: prefer saved broker accounts (with auto-trade enabled),
        // fall back to legacy OANDA-from-localStorage if no saved account exists.
        const autoAccounts = (brokerAccountsQ.data || []).filter((a: any) =>
          a.autoTradeEnabled && a.isActive && a.connectionStatus !== "error"
        );

        // Only execute signals the AI consensus actually confirmed (not HOLD).
        const executable = data.confirmedSignals.filter((sig: any) => sig.aiConsensus?.signal === sig.signal);

        if (autoAccounts.length > 0 && executable.length > 0) {
          for (const sig of executable) {
            for (const acc of autoAccounts) {
              executeBrokerSignal.mutate({
                accountId: acc.id,
                pair: sig.pair,
                direction: sig.signal as "BUY" | "SELL",
                confidence: sig.confidence,
                stopLoss: parseFloat(sig.stopLoss) || undefined,
                takeProfit: parseFloat(sig.takeProfit) || undefined,
              });
            }
          }
          toast.info(`🤖 جسر التنفيذ: ${autoAccounts.length} حساب نشط × ${executable.length} إشارة مؤكدة`);
        } else if (autoAccounts.length > 0) {
          toast.info("⏸️ لم يؤكد إجماع AI أي إشارة — لم يُنفَّذ شيء");
        }
      } else {
        toast.info(`✅ تم فحص ${data.totalPairsScanned} أزواج — لا تقاطع حالياً`);
      }
    },
    onError: (err) => toast.error(`خطأ: ${err.message}`),
  });

  const analyzeMutation = trpc.tradingAnalysis.analyzeMarket.useMutation({
    onSuccess: (data: any) => {
      setTradingData(data as unknown as TradingData);
      setChartMode("analysis");
      const ok = (data as unknown as TradingData).results.filter((r: AnalysisResult) => r.available && !r.error).length;
      toast.success(`اكتمل التحليل! ${ok}/3 نماذج أجابت`);
    },
    onError: (err: any) => {
      setHasRun(false);
      if (err.data?.code === "PRECONDITION_FAILED") {
        toast.error("أضف TWELVE_DATA_API_KEY في إعدادات المنصة أولاً");
      } else if (err.data?.code === "TOO_MANY_REQUESTS") {
        toast.error("نفدت نقاطك اليومية.");
      } else {
        toast.error(`خطأ: ${err.message}`);
      }
    },
  });

  const journalUtils = trpc.useUtils();
  const journalLogMut = trpc.tradingAnalysis.journalLog.useMutation({
    onSuccess: () => {
      toast.success("📔 تم تسجيل الإشارة — ستُقيَّم تلقائياً");
      journalUtils.tradingAnalysis.journalStats.invalidate();
      journalUtils.tradingAnalysis.journalList.invalidate();
    },
    onError: (err: any) => toast.error(`تعذّر التسجيل: ${err.message}`),
  });

  const handleAnalyze = (pair = selectedPair, tf = selectedTf) => {
    setSelectedPair(pair);
    setSelectedTf(tf);
    setTradingData(null);
    setHasRun(true);
    analyzeMutation.mutate({ pair: pair as any, timeframe: tf as any });
  };

  const handleSendToTelegram = () => {
    if (!tradingData) return;
    const { decision: dominant, avgConf } = aiFinalDecision(tradingData.results, tradingData.technicalVerdict, tradingData.decision, tradingData.proReport);

    telegramMut.mutate({
      pair: tradingData.pair,
      timeframe: tradingData.timeframe,
      price: tradingData.currentPrice,
      signal: dominant,
      confidence: avgConf,
      indicators: {
        rsi: tradingData.indicators.rsi,
        macd: tradingData.indicators.macd,
        sma20: tradingData.indicators.sma20,
        sma50: tradingData.indicators.sma50,
        sma200: tradingData.indicators.sma200 ?? null,
        bb: tradingData.indicators.bb,
        atr: tradingData.indicators.atr,
        ...(tradingData.indicators as any).stoch && { stoch: (tradingData.indicators as any).stoch },
        ...(tradingData.indicators as any).williamsR !== undefined && { williamsR: (tradingData.indicators as any).williamsR },
        ...(tradingData.indicators as any).adx && { adx: (tradingData.indicators as any).adx },
        ...(tradingData.indicators as any).pivots && { pivots: (tradingData.indicators as any).pivots },
      },
      strategySignals: tradingData.strategySignals.map(s => ({
        name: s.name,
        signal: s.signal,
        strength: s.strength,
        emoji: s.emoji,
      })),
      filterResults: tradingData.filterResults.map(f => ({
        name: f.name,
        passed: f.passed,
        desc: f.desc,
        emoji: f.emoji,
      })),
      aiResults: tradingData.results.map(r => ({
        name: r.providerName,
        icon: r.icon,
        signal: r.signal,
        confidence: r.confidence,
        reasoning: r.reasoning,
        entryZone: r.entryZone,
        stopLoss: r.stopLoss,
        takeProfit: r.takeProfit,
        risk: r.risk,
        available: r.available,
      })),
    });
  };

  if (authLoading) {
    return (
      <div className="h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }
  if (!isAuthenticated) {
    return (
      <div className="h-screen flex items-center justify-center bg-background p-4">
        <div className="bg-card border border-border rounded-2xl p-8 max-w-md w-full text-center space-y-4">
          <BarChart3 className="w-16 h-16 mx-auto text-primary opacity-60" />
          <h2 className="text-2xl font-bold">تحليل الأسواق</h2>
          <p className="text-muted-foreground">سجّل دخولك للوصول إلى محلل الأسواق المالية</p>
          <Button asChild className="w-full"><a href={getLoginUrl()}>تسجيل الدخول</a></Button>
        </div>
      </div>
    );
  }

  const analysisNews = tradingData?.economicNews ?? [];

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col" dir="rtl">
      {/* Top Bar */}
      <header className="h-12 bg-card border-b border-border flex items-center justify-between px-4 shrink-0">
        <div className="flex items-center gap-3">
          <Link href="/" className="text-muted-foreground hover:text-primary transition-colors">
            <Home className="w-4 h-4" />
          </Link>
          <div className="w-px h-5 bg-border" />
          <BarChart3 className="w-5 h-5 text-emerald-400" />
          <span className="font-bold text-sm">محلل الأسواق المالية</span>
          <span className="text-xs bg-emerald-400/10 text-emerald-400 px-2 py-0.5 rounded-full">AI × 3</span>
          <span className="text-xs bg-violet-400/10 text-violet-400 px-2 py-0.5 rounded-full">16 استراتيجية</span>
          <span className="text-xs bg-blue-400/10 text-blue-400 px-2 py-0.5 rounded-full">5 فلاتر</span>
        </div>
        <div className="text-xs text-muted-foreground hidden sm:flex items-center gap-1">
          <AlertTriangle className="w-3 h-3 text-amber-400" />
          تحليل تعليمي وليس نصيحة مالية
        </div>
      </header>

      <div className="flex-1 flex flex-col max-w-7xl w-full mx-auto px-3 sm:px-6 py-4 gap-4">

        {/* Signal Bot — mobile binary-options signals on live pairs */}
        <Link href="/trading/bot"
          className="flex items-center gap-3 rounded-2xl border border-orange-400/40 bg-gradient-to-l from-orange-500/20 to-transparent px-4 py-3 hover:border-orange-400/70 transition-colors">
          <Zap className="w-5 h-5 text-orange-400 shrink-0" />
          <div className="flex-1">
            <div className="font-bold text-sm">بوت الإشارات — خيارات ثنائية على أزواج حية</div>
            <div className="text-[11px] text-muted-foreground">اختر الزوج والفريم ← Claude يعطي صاعد/هابط ← سجل نتائج حقيقي</div>
          </div>
          <span className="text-xs font-bold text-orange-300">افتح ←</span>
        </Link>

        {/* Pair & Timeframe Selector */}
        <div className="bg-card border border-border rounded-2xl p-4 space-y-4">
          <div>
            <div className="text-xs text-muted-foreground mb-2 font-medium">اختر الزوج</div>
            <div className="flex flex-wrap gap-2">
              {PAIRS.map(pair => (
                <button
                  key={pair.id}
                  onClick={() => setSelectedPair(pair.id)}
                  className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-sm font-medium transition-all ${
                    selectedPair === pair.id
                      ? "bg-primary text-primary-foreground border-primary shadow-sm scale-105"
                      : "bg-secondary/50 border-border hover:bg-secondary text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <span className="text-base">{pair.flag}</span>
                  <span>{pair.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            <div className="text-xs text-muted-foreground font-medium shrink-0">الإطار الزمني:</div>
            <div className="flex gap-2">
              {TIMEFRAMES.map(tf => (
                <button
                  key={tf.id}
                  onClick={() => setSelectedTf(tf.id)}
                  className={`px-3 py-1.5 rounded-lg border text-sm font-bold transition-all flex items-center gap-1 ${
                    selectedTf === tf.id
                      ? "bg-emerald-500 text-white border-emerald-500 shadow-sm"
                      : "bg-secondary/50 border-border hover:bg-secondary text-muted-foreground"
                  }`}
                >
                  <span className="text-xs">{tf.icon}</span>{tf.label}
                </button>
              ))}
            </div>
            <div className="flex-1" />
            <Button
              onClick={() => handleAnalyze()}
              disabled={analyzeMutation.isPending}
              className="gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold shrink-0"
            >
              {analyzeMutation.isPending ? (
                <><Loader2 className="w-4 h-4 animate-spin" /> جاري التحليل...</>
              ) : (
                <><Zap className="w-4 h-4" /> تحليل الآن</>
              )}
            </Button>
          </div>
        </div>

        {/* Quick Scan with auto-refresh */}
        <QuickScanPanel onSelectPair={(pair, tf) => handleAnalyze(pair, tf)} />

        {/* Convergence Panel (التطابق) */}
        <ConvergencePanel onSelectPair={(pair, tf) => handleAnalyze(pair, tf)} />

        {/* Main Content */}
        <div className="flex flex-col lg:flex-row gap-4 flex-1">
          {/* Chart */}
          <div className="flex-1 min-h-[380px] lg:min-h-0 bg-card border border-border rounded-2xl overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2 border-b border-border bg-card/80 backdrop-blur-sm">
              <span className="text-base">{currentPair.flag}</span>
              <span className="font-bold text-sm">{currentPair.label}</span>
              <span className="text-xs text-muted-foreground">{currentPair.desc}</span>
              <div className="flex-1" />
              {tradingData && (
                <div className="flex text-xs rounded-lg overflow-hidden border border-border">
                  <button onClick={() => setChartMode("analysis")} className={`px-2 py-0.5 ${chartMode === "analysis" ? "bg-primary text-primary-foreground" : "bg-secondary"}`}>شارت التحليل</button>
                  <button onClick={() => setChartMode("tv")} className={`px-2 py-0.5 ${chartMode === "tv" ? "bg-primary text-primary-foreground" : "bg-secondary"}`}>TradingView</button>
                </div>
              )}
              <span className="text-xs bg-secondary px-2 py-0.5 rounded-full font-bold">{currentTf.label}</span>
            </div>
            {tradingData && !analyzeMutation.isPending && <LivePriceSync data={tradingData} />}
            {tradingData && chartMode === "analysis" && !analyzeMutation.isPending ? (
              <AnalysisChart data={tradingData} />
            ) : (
              <iframe
                ref={iframeRef}
                src={chartUrl}
                className="w-full h-[380px] lg:h-full border-0"
                allowTransparency={true}
                allow="fullscreen"
                title={`${currentPair.label} Chart`}
              />
            )}
          </div>

          {/* Right Panel */}
          <div className="w-full lg:w-72 flex flex-col gap-4">
            {!hasRun && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="bg-card border border-border rounded-2xl p-5 text-center space-y-3"
              >
                <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-emerald-400/10 mb-1">
                  <BarChart3 className="w-7 h-7 text-emerald-400" />
                </div>
                <h2 className="font-bold text-base">محلل الأسواق بـ AI × 3</h2>
                <p className="text-muted-foreground text-xs leading-relaxed">
                  16 استراتيجية + 5 فلاتر (4 تقنية + الأخبار) + 3 نماذج AI + إشارات تلقائية
                </p>
                <div className="grid grid-cols-3 gap-1.5 text-xs">
                  <div className="bg-violet-500/10 border border-violet-500/20 rounded-lg p-1.5 text-violet-400 text-center">🟣 Claude Opus 4</div>
                  <div className="bg-cyan-500/10 border border-cyan-500/20 rounded-lg p-1.5 text-cyan-400 text-center">💎 Gemini Pro</div>
                  <div className="bg-yellow-500/10 border border-yellow-500/20 rounded-lg p-1.5 text-yellow-400 text-center">⚡ DeepSeek R1</div>
                </div>
                <div className="bg-amber-400/10 rounded-xl p-3 text-xs text-amber-400 text-right">
                  ⚠️ للأغراض التعليمية فقط.
                </div>
              </motion.div>
            )}

            {tradingData && !analyzeMutation.isPending && (
              <IndicatorsPanel data={tradingData} />
            )}

            {analyzeMutation.isPending && (
              <div className="bg-card border border-border rounded-2xl p-5 flex flex-col items-center gap-3">
                <Loader2 className="w-8 h-8 animate-spin text-emerald-400" />
                <div className="text-sm font-medium">يجري التحليل...</div>
                <div className="text-xs text-muted-foreground text-center">
                  16 استراتيجية + 5 فلاتر + 3 نماذج AI + أخبار اقتصادية
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Analysis Results */}
        <AnimatePresence>
          {hasRun && (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              className="space-y-4"
            >
              {/* Desk-style professional report — the main technical analysis */}
              {tradingData && !analyzeMutation.isPending && tradingData.proReport && <ProReportCard r={tradingData.proReport} />}

              {/* Descriptive market reading — statistical S/R levels + extremes (never a signal) */}
              {tradingData && !analyzeMutation.isPending && tradingData.marketReading && (
                <MarketReadingCard r={tradingData.marketReading} decimals={tradingData.proReport?.decimals ?? (String(tradingData.pair ?? "").includes("JPY") ? 3 : 5)} />
              )}

              {/* Deterministic Technical Verdict — objective aggregate of all layers */}
              {/* Without the professional report (older server) the rule verdict is the decision; with it, ONE decision only. */}
              {tradingData && !analyzeMutation.isPending && tradingData.technicalVerdict && !tradingData.proReport && (
                <details className="rounded-2xl border border-border bg-card/40 p-2" open>
                <summary className="cursor-pointer select-none text-sm font-semibold px-2 py-1">تفاصيل: قرار القواعد الفنية والأدلة الخمس</summary>
                <div
                  className={`rounded-xl border-2 px-4 py-4 ${
                    (tradingData.decision?.direction ?? tradingData.technicalVerdict.direction) === "BUY"
                      ? "bg-emerald-500/10 border-emerald-500/50"
                      : (tradingData.decision?.direction ?? tradingData.technicalVerdict.direction) === "SELL"
                      ? "bg-red-500/10 border-red-500/50"
                      : "bg-amber-500/10 border-amber-500/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-lg">⚙️</span>
                      <span className="text-xs uppercase tracking-wide text-white/60">القرار الفني النهائي — بدون AI</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span
                        className={`text-lg font-extrabold ${
                          (tradingData.decision?.direction ?? tradingData.technicalVerdict.direction) === "BUY"
                            ? "text-emerald-400"
                            : (tradingData.decision?.direction ?? tradingData.technicalVerdict.direction) === "SELL"
                            ? "text-red-400"
                            : "text-amber-400"
                        }`}
                      >
                        {(tradingData.decision?.direction ?? tradingData.technicalVerdict.direction) === "BUY"
                          ? "🟢 شراء"
                          : (tradingData.decision?.direction ?? tradingData.technicalVerdict.direction) === "SELL"
                          ? "🔴 بيع"
                          : "🟡 انتظار"}
                      </span>
                      <span className="text-sm font-bold text-white/80 tabular-nums">
                        {(tradingData.decision?.direction ?? tradingData.technicalVerdict.direction) === "HOLD" ? ""
                          : tradingData.decision?.source === "calibrated" ? `مُقاس ${fmtR(tradingData.decision.expectancyR ?? 0)} لكل صفقة`
                          : `توافق ${tradingData.technicalVerdict.agreement ?? tradingData.technicalVerdict.confidence}% (ليست نسبة فوز)`}
                      </span>
                    </div>
                  </div>
                  {tradingData.decision && (
                    <div className="mb-2 space-y-1">
                      <div className="text-sm font-semibold text-white/90">{tradingData.decision.summary}</div>
                      {(() => {
                        const lv = fxLevels(tradingData.decision, tradingData.currentPrice);
                        const d = priceDecimals(selectedPair);
                        return (
                          <div className="text-xs text-white/70 space-y-0.5">
                            {lv && (
                              <div className="font-mono tabular-nums">
                                🎯 دخول {tradingData.currentPrice.toFixed(d)} | <span className="text-red-300">🛑 وقف {lv.sl.toFixed(d)}</span> | <span className="text-emerald-300">✅ هدف {lv.tp.toFixed(d)}</span>
                              </div>
                            )}
                            <div>📐 {tradingData.decision.levelsLabel}</div>
                          </div>
                        );
                      })()}
                      <div className={`rounded-lg px-3 py-2 text-xs ${tradingData.decision.source === "calibrated" ? "bg-emerald-500/10 text-emerald-200" : "bg-white/5 text-white/70"}`}>
                        {tradingData.decision.source === "calibrated" ? "🎯 " : "ℹ️ "}{tradingData.decision.valueLabel}
                      </div>
                    </div>
                  )}
                  {tradingData.decision?.families?.length ? (
                    <div className="mb-2 space-y-1">
                      <div className="text-[11px] uppercase tracking-wide text-white/50">الأدلة الخمس المستقلة</div>
                      {tradingData.decision.families.map(f => (
                        <div key={f.id} className="flex gap-2 text-xs leading-relaxed">
                          <span>{f.lean > 0 ? "🟢" : f.lean < 0 ? "🔴" : "⚪"}</span>
                          <span><b className="text-white/90">{f.name}:</b> <span className="text-white/70">{f.text}</span></span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {(tradingData.decision?.blockers?.length ?? 0) > 0 && (
                    <ul className="mb-2 text-xs text-amber-300 space-y-0.5">
                      {tradingData.decision!.blockers.map((b, i) => <li key={i}>⛔ {b}</li>)}
                    </ul>
                  )}
                  <details className="text-xs text-white/60">
                    <summary className="cursor-pointer select-none">تفاصيل القواعد الفنية</summary>
                    <ul className="mt-1 space-y-0.5 leading-relaxed">
                      {tradingData.technicalVerdict.reasons.map((r, i) => (
                        <li key={i}>• {r}</li>
                      ))}
                    </ul>
                  </details>
                </div>
                </details>
              )}

              {tradingData && !analyzeMutation.isPending && (
                <ConsensusBanner results={tradingData.results} news={analysisNews} verdict={tradingData.technicalVerdict} decision={tradingData.decision} pro={tradingData.proReport} />
              )}

              {tradingData && !analyzeMutation.isPending && (
                <RiskCalculator
                  pair={selectedPair}
                  currentPrice={tradingData.currentPrice}
                  timeframe={selectedTf}
                  direction={(tradingData.proReport ? (tradingData.proReport.plan.action === "WAIT" ? "HOLD" : tradingData.proReport.plan.action) : (tradingData.decision?.direction ?? tradingData.technicalVerdict?.direction))}
                  confidence={tradingData.decision?.value ?? tradingData.technicalVerdict?.confidence}
                  suggested={proLevels(tradingData.proReport) ?? fxLevels(tradingData.decision, tradingData.currentPrice)}
                  logging={journalLogMut.isPending}
                  onLog={(p) => journalLogMut.mutate({
                    pair: selectedPair,
                    timeframe: selectedTf,
                    direction: ((tradingData.proReport && tradingData.proReport.plan.action !== "WAIT" ? tradingData.proReport.plan.action : (tradingData.decision?.direction ?? tradingData.technicalVerdict?.direction)) as "BUY" | "SELL"),
                    entry: p.entry,
                    stopLoss: p.stopLoss,
                    takeProfit: p.takeProfit,
                    confidence: tradingData.decision?.value ?? tradingData.technicalVerdict?.confidence ?? 0,
                    source: "manual",
                  })}
                />
              )}

              {tradingData && !analyzeMutation.isPending && <JournalPanel />}

              {/* Live news filter banner — deterministic real-time countdown gate */}
              {tradingData && !analyzeMutation.isPending && tradingData.newsRisk && (
                <div
                  className={`rounded-xl border px-4 py-3 flex items-center gap-3 ${
                    tradingData.newsRisk.dangerZone
                      ? "bg-red-500/10 border-red-500/40 text-red-300"
                      : tradingData.newsRisk.cautionZone
                      ? "bg-amber-500/10 border-amber-500/40 text-amber-300"
                      : "bg-emerald-500/5 border-emerald-500/25 text-emerald-300"
                  }`}
                >
                  <span className="text-lg shrink-0">🕒</span>
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] uppercase tracking-wide opacity-70">فلتر الأخبار الحي (Live)</div>
                    <div className="text-sm font-semibold leading-snug">{tradingData.newsRisk.label}</div>
                  </div>
                  {tradingData.newsRisk.minutesUntil !== null && (
                    <div className="text-center shrink-0">
                      <div className="text-lg font-bold tabular-nums">
                        {Math.abs(tradingData.newsRisk.minutesUntil) >= 60
                          ? `${Math.floor(Math.abs(tradingData.newsRisk.minutesUntil) / 60)}h${Math.abs(tradingData.newsRisk.minutesUntil) % 60}m`
                          : `${Math.abs(tradingData.newsRisk.minutesUntil)}m`}
                      </div>
                      <div className="text-[10px] opacity-70">
                        {tradingData.newsRisk.minutesUntil >= 0 ? "حتى الخبر" : "منذ الخبر"}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Higher-timeframe (MTF) bias banner — top-down context */}
              {tradingData && !analyzeMutation.isPending && tradingData.htf && (
                <div
                  className={`rounded-xl border px-4 py-3 flex items-center gap-3 ${
                    tradingData.htf.bias === "BUY"
                      ? "bg-emerald-500/10 border-emerald-500/40 text-emerald-300"
                      : tradingData.htf.bias === "SELL"
                      ? "bg-red-500/10 border-red-500/40 text-red-300"
                      : "bg-white/5 border-white/15 text-white/70"
                  }`}
                >
                  <span className="text-lg shrink-0">🧭</span>
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] uppercase tracking-wide opacity-70">
                      انحياز الإطار الأعلى · {tradingData.htf.interval}
                    </div>
                    <div className="text-sm font-semibold leading-snug">
                      {tradingData.htf.trend === "صاعد" ? "📈 صاعد" : tradingData.htf.trend === "هابط" ? "📉 هابط" : "↔️ عرضي"} — {tradingData.htf.note}
                    </div>
                  </div>
                </div>
              )}

              {/* The 16 strategies and 4 filters are details behind the decision, not the decision */}
              {tradingData && !analyzeMutation.isPending && (tradingData.strategySignals?.length > 0 || tradingData.filterResults?.length > 0) && (
                <details className="rounded-2xl border border-border bg-card/50 p-3">
                  <summary className="cursor-pointer select-none text-sm font-semibold">
                    تفاصيل: {tradingData.strategySignals?.length ?? 0} استراتيجية و{tradingData.filterResults?.length ?? 0} فلاتر (مدخلات القرار، كثير منها يقيس الاتجاه نفسه)
                  </summary>
                  <div className="mt-3 space-y-4">
                    {tradingData.strategySignals?.length > 0 && <StrategyPanel signals={tradingData.strategySignals} />}
                    {tradingData.filterResults?.length > 0 && <FilterPanel filters={tradingData.filterResults} news={analysisNews} />}
                  </div>
                </details>
              )}

              {/* 3 AI Model Cards — Claude Opus 4 + Gemini Pro + DeepSeek */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {PROVIDER_ORDER.map(provider => {
                  const result = tradingData?.results.find(r => r.provider === provider);
                  return (
                    <ModelCard
                      key={provider}
                      provider={provider}
                      result={result}
                      isLoading={analyzeMutation.isPending && !result}
                    />
                  );
                })}
              </div>

              {/* Action buttons */}
              {tradingData && !analyzeMutation.isPending && (
                <>
                <div className="flex justify-center gap-3 flex-wrap">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleAnalyze()}
                    className="gap-2 text-xs"
                  >
                    <RefreshCw className="w-3 h-3" /> إعادة التحليل
                  </Button>
                  <Button
                    size="sm"
                    onClick={handleSendToTelegram}
                    disabled={telegramMut.isPending}
                    className="gap-2 text-xs bg-blue-600 hover:bg-blue-700 text-white"
                  >
                    {telegramMut.isPending
                      ? <><Loader2 className="w-3 h-3 animate-spin" /> إرسال...</>
                      : <><Send className="w-3 h-3" /> إرسال لـ Telegram</>
                    }
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => autoSignalMut.mutate({ pairs: PAIRS.map(p => p.id) })}
                    disabled={autoSignalMut.isPending}
                    className="gap-2 text-xs bg-gradient-to-r from-amber-600 to-red-600 hover:from-amber-500 hover:to-red-500 text-white"
                  >
                    {autoSignalMut.isPending
                      ? <><Loader2 className="w-3 h-3 animate-spin" /> فحص تلقائي...</>
                      : <><Zap className="w-3 h-3" /> إشارات تلقائية (3 فريمات)</>
                    }
                  </Button>

                  {/* Auto-execution is configured per saved broker account (credentials encrypted server-side) */}
                  <Link href="/trading-brokers">
                    <Button size="sm" variant="outline" className="gap-2 text-xs border-cyan-500/30 text-cyan-400">
                      {(brokerAccountsQ.data || []).some((a: any) => a.autoTradeEnabled && a.isActive)
                        ? "🟢 التنفيذ التلقائي: مفعّل"
                        : "⚡ ربط حساب وساطة"}
                    </Button>
                  </Link>
                </div>
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
