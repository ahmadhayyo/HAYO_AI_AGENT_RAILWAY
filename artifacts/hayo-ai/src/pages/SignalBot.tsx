/** Mobile signal monitor. Technical consensus is shared with the scanner. */
import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import { trpc } from "../lib/trpc";
import {
  ArrowRight,
  TrendingUp,
  TrendingDown,
  Loader2,
  Activity,
  Layers,
  MoveVertical,
  Zap,
  Globe2,
  LineChart,
  Crosshair,
  Gauge,
  RefreshCw,
  Sparkles,
  CalendarDays,
  Radio,
  MinusCircle,
} from "lucide-react";

type Reading = { key: string; label: string; value: string; lean: -1 | 0 | 1 };
type Trade = {
  id: number;
  pair: string;
  frame: string;
  frameSec: number;
  durationSec: number;
  direction: "HIGHER" | "LOWER" | "NEUTRAL";
  source: string;
  confidence: number;
  entry: number;
  entryAt: number;
  expiryAt: number;
  exitPrice: number | null;
  status: "open" | "win" | "loss" | "tie" | "void";
  approx: boolean;
  provider: string;
  reason: string;
  readings: Reading[];
  durationBy: "frame" | "ai";
};

const ICONS: Record<string, any> = {
  trend: TrendingUp,
  level: Layers,
  move: MoveVertical,
  momentum: Zap,
  session: Globe2,
  ema: LineChart,
  atLevel: Crosshair,
  rsi: Gauge,
};
const PLACEHOLDER: { key: string; label: string }[] = [
  { key: "trend", label: "الاتجاه" },
  { key: "level", label: "الدعم / المقاومة" },
  { key: "move", label: "الحركة" },
  { key: "momentum", label: "الزخم" },
  { key: "session", label: "الجلسة" },
  { key: "ema", label: "EMA متكيّف" },
  { key: "atLevel", label: "السعر عند مستوى" },
  { key: "rsi", label: "RSI" },
];
const FRAME_LABEL: Record<string, string> = {
  "5s": "5 ث",
  "10s": "10 ث",
  "15s": "15 ث",
  "30s": "30 ث",
  "1m": "1 د",
  "2m": "2 د",
  "3m": "3 د",
  "5m": "5 د",
  "15m": "15 د",
};

type Market = "all" | "live" | "otc";
const MARKETS: readonly [Market, string][] = [
  ["all", "الكل"],
  ["live", "حي"],
  ["otc", "OTC"],
];
function MarketToggle({ value, onChange }: { value: Market; onChange: (m: Market) => void }) {
  return (
    <div className="flex gap-1.5">
      {MARKETS.map(([k, label]) => (
        <button
          key={k}
          onClick={() => onChange(k)}
          className={`flex-1 h-9 rounded-xl text-[13px] border ${value === k ? (k === "otc" ? "border-fuchsia-400/70 text-fuchsia-300 bg-fuchsia-500/10 font-bold" : "border-orange-400/70 text-orange-300 bg-orange-500/10 font-bold") : "border-white/10 text-white/60"}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

const fmtDur = (s: number) =>
  s < 60
    ? `${s} ثانية`
    : s % 60 === 0
      ? `${s / 60} دقيقة`
      : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} د`;
const mmss = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function Spark({ data, up }: { data: number[]; up: boolean }) {
  if (data.length < 2) return null;
  const min = Math.min(...data),
    max = Math.max(...data),
    r = max - min || 1;
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * 100},${30 - ((v - min) / r) * 28 - 1}`).join(" ");
  return (
    <svg
      viewBox="0 0 100 30"
      preserveAspectRatio="none"
      className="absolute inset-x-0 bottom-0 h-12 w-full opacity-40"
    >
      <polyline
        points={pts}
        fill="none"
        stroke={up ? "#34d399" : "#f87171"}
        strokeWidth="1.2"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function ReadingTile({ r, label, k, shown }: { r?: Reading; label: string; k: string; shown: boolean }) {
  const Icon = ICONS[k] ?? Activity;
  const color = !r
    ? "text-white/40"
    : r.lean > 0
      ? "text-emerald-300"
      : r.lean < 0
        ? "text-red-300"
        : "text-white/70";
  return (
    <div
      className={`rounded-2xl border p-3 min-h-[68px] transition-colors ${shown ? "border-white/10 bg-white/[0.04]" : "border-white/5 bg-white/[0.02]"}`}
    >
      <div className="flex items-center gap-2 text-[13px] font-semibold text-white/85">
        <Icon className="w-4 h-4 text-white/60 shrink-0" />
        <span className="truncate">{r?.label ?? label}</span>
      </div>
      <div className={`mt-1 text-[12px] leading-snug ${color}`}>
        {shown && r ? (
          r.value
        ) : (
          <span className="inline-flex gap-1 text-white/30">
            <span className="animate-pulse">•</span>
            <span className="animate-pulse [animation-delay:150ms]">•</span>
            <span className="animate-pulse [animation-delay:300ms]">•</span>
          </span>
        )}
      </div>
    </div>
  );
}

type Preset = { pair: string; frame: string; n: number } | null;

/**
 * The OTC browser bridge: pasted into the owner's Quotex tab (DevTools console). Quotex is behind
 * Cloudflare, which blocks every non-browser client, so the logged-in page itself opens the
 * Quotex socket and forwards OTC ticks + candles to this platform. Read-only: never trades.
 */

function SignalTab({ preset }: { preset: Preset }) {
  const meta = trpc.tradingAnalysis.signalBotMeta.useQuery(undefined, { refetchInterval: 15_000 });
  const [copied, setCopied] = useState(false);
  const [pair, setPair] = useState("EURUSD");
  const [frame, setFrame] = useState("1m");
  const [durationBy, setDurationBy] = useState<"frame" | "ai">("frame");
  const [now, setNow] = useState(Date.now());
  const [useAI, setAI] = useState(true);
  const analyze = trpc.tradingAnalysis.signalBotAnalyze.useMutation();
  const res = analyze.data as any;
  const trade: Trade | undefined =
    res?.trade?.pair === pair && res?.trade?.frame === frame && res?.trade?.durationBy === durationBy
      ? res.trade
      : undefined;
  const revealed = trade ? PLACEHOLDER.length : 0;
  const expired = !!trade && now >= trade.expiryAt;

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  const run = () => {
    analyze.reset();
    analyze.mutate({ pair, frame, durationBy, useAI });
  };
  // a pair picked in "فرص الآن" arrives here and is analysed at once
  useEffect(() => {
    if (!preset) return;
    setPair(preset.pair);
    setFrame(preset.frame);
    analyze.reset();
    analyze.mutate({ pair: preset.pair, frame: preset.frame, durationBy, useAI });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset?.n]);
  const busy = analyze.isPending;
  const crypto: string[] = (meta.data as any)?.crypto ?? ["BTCUSD", "ETHUSD"];
  const fxClosed = !!meta.data && !meta.data.marketOpen;
  const isOtcPair = pair.endsWith("_OTC");
  const otc = (meta.data as any)?.otc as { configured: boolean; status: string; lastError: string } | undefined;
  const otcLive = otc?.status === "authorized";
  // opened as the panel inside the Quotex page (userscript): the bridge is already installed there
  const inQx = useMemo(() => {
    try {
      return window.self !== window.top || /[?&]inqx=1/.test(window.location.search);
    } catch {
      return true;
    }
  }, []);
  const closed = (fxClosed && !crypto.includes(pair) && !isOtcPair) || (isOtcPair && !otcLive);
  // weekend: start on a crypto pair so the bot can be used right away
  useEffect(() => {
    if (fxClosed && !isOtcPair && !crypto.includes(pair))
      setPair("BTCUSD"); /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [fxClosed]);
  const neutral = !!res?.neutral;
  const up = res?.signal === "HIGHER";
  const dec = res?.decimals ?? 5;

  const cons = res?.consensus as
    | {
        frameDir: number;
        lowerFrame: string | null;
        higherFrame: string | null;
        lowerDir: number | null;
        higherDir: number | null;
      }
    | undefined;
  const dirWord = (d: number | null | undefined) =>
    d === 1 ? "صاعد" : d === -1 ? "هابط" : d == null ? "—" : "محايد";
  const status: Record<string, string> = {
    ready: "متصل",
    warming: "تجميع الأسعار",
    closed: "مغلق",
    unknown: "بانتظار حالة السوق",
    stale: "السعر متأخر",
  };
  return (
    <div className="space-y-3">
      {isOtcPair && !otcLive && inQx && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[12px] text-amber-100 leading-relaxed flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          <div>
            يعيد الاتصال بصفحة Quotex تلقائياً… أبقِ الشاشة مضاءة وصفحة Quotex في الواجهة. لا حاجة لإعادة التثبيت.
          </div>
        </div>
      )}
      {isOtcPair && !otcLive && !inQx && (
        <div className="rounded-2xl border border-fuchsia-400/30 bg-fuchsia-500/10 p-3 text-[12px] text-fuchsia-100 leading-relaxed space-y-2">
          <div className="font-bold text-[13px]">ربط أزواج OTC (Quotex)</div>
          <div>Quotex تقبل المتصفح فقط، لذلك يرسل متصفحك أسعار OTC إلى البوت. اختر طريقة:</div>
          <div className="rounded-xl bg-black/25 p-2 space-y-1">
            <div className="font-bold">⭐ تلقائي — مرة واحدة فقط (موبايل أو كمبيوتر)</div>
            <ol className="list-decimal pr-4 space-y-1">
              <li>
                <b>موبايل أندرويد:</b> ثبّت متصفح <b>Firefox</b> ← القائمة ⋮ ← الإضافات ← ثبّت <b>Tampermonkey</b>.{" "}
                <b>كمبيوتر:</b> ثبّت إضافة Tampermonkey في Chrome.
              </li>
              <li>
                افتح هذا البوت في نفس المتصفح واضغط زر «تثبيت الربط التلقائي» ← <b>Install</b>.
              </li>
              <li>
                من الآن افتح Quotex (الحساب التجريبي) فقط: الربط يعمل وحده، ويظهر زر <b>🤖 البوت</b> داخل صفحة
                Quotex لتستعمل البوت دون مغادرتها.
              </li>
            </ol>
            {(otc as any)?.bridgeToken && (
              <a
                href={`/api/otc/u/${(otc as any).bridgeToken}/hayo-otc.user.js`}
                target="_blank"
                rel="noreferrer"
                className="block w-full h-10 leading-10 text-center rounded-xl bg-fuchsia-500 text-black font-bold"
              >
                تثبيت الربط التلقائي
              </a>
            )}
          </div>
          <details className="rounded-xl bg-black/15 p-2">
            <summary className="cursor-pointer">يدوي — لصق في الكمبيوتر (كل مرة)</summary>
            <ol className="list-decimal pr-4 space-y-1 mt-1">
              <li>افتح Quotex في Chrome على الحساب التجريبي.</li>
              <li>
                اضغط «انسخ سكربت الربط» ثم في تبويب Quotex: <b>Ctrl+Shift+J</b> ← <b>Ctrl+V</b> ← <b>Enter</b>.
              </li>
            </ol>
            {(otc as any)?.bridgeToken && (
              <button
                onClick={() => {
                  fetch(`/api/otc/script/${(otc as any).bridgeToken}`)
                    .then((r) => r.text())
                    .then((s) =>
                      navigator.clipboard
                        .writeText(s)
                        .then(() => {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 4000);
                        })
                        .catch(() => window.prompt("انسخ السكربت:", s)),
                    );
                }}
                className="mt-2 w-full h-9 rounded-xl bg-white/10 font-bold"
              >
                {copied ? "✓ تم النسخ — الصقه في تبويب Quotex" : "انسخ سكربت الربط"}
              </button>
            )}
          </details>
          <div className="text-fuchsia-200/60 text-[11px]">
            الحالة: {otc?.status === "authorized" ? "متصل" : "غير متصل"} · يتحدّث كل 15 ثانية. السكربت يقرأ الأسعار
            فقط ولا يفتح صفقات.
          </div>
        </div>
      )}
      {closed && !isOtcPair && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[13px] text-amber-200">
          سوق الفوركس مغلق الآن — يعمل من الأحد 21:00 إلى الجمعة 21:00 بتوقيت UTC.
          <div className="mt-2 flex gap-2">
            {crypto.map((c) => (
              <button
                key={c}
                onClick={() => setPair(c)}
                className="px-3 py-1 rounded-lg bg-amber-400 text-black font-bold text-[12px]"
              >
                جرّب {c.slice(0, 3)}/USD الآن (24/7)
              </button>
            ))}
          </div>
        </div>
      )}
      {fxClosed && !closed && !isOtcPair && (
        <div className="rounded-2xl border border-sky-400/30 bg-sky-500/10 p-2.5 text-[12px] text-sky-200">
          الفوركس مغلق — تعمل الآن على عملة رقمية (تتداول 24/7). النتائج تُسجَّل في نفس السجل.
        </div>
      )}

      {/* pair + frame */}
      <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3 space-y-3">
        <div className="flex items-center gap-2">
          <Radio className="w-4 h-4 text-emerald-400" />
          <select
            value={pair}
            onChange={(e) => {
              analyze.reset();
              setPair(e.target.value);
            }}
            disabled={busy}
            className="flex-1 bg-transparent text-lg font-bold outline-none [&>option]:bg-zinc-900"
          >
            <optgroup label="أسواق حية">
              {(meta.data?.pairs ?? [{ id: "EURUSD", label: "EUR/USD" }])
                .filter((p: any) => !p.id.endsWith("_OTC"))
                .map((p: any) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
            </optgroup>
            {(["major", "exotic"] as const).map((kind) => {
              const st: any[] = ((otc as any)?.state ?? [])
                .filter((x: any) => (kind === "exotic") === !!x.exotic)
                .sort((a: any, b: any) => Number(b.open) - Number(a.open) || a.label.localeCompare(b.label));
              return (
                <optgroup
                  key={kind}
                  label={`${kind === "exotic" ? "OTC نادر (بلا شبيه في السوق الحي)" : "OTC · Quotex"}${otcLive ? "" : " — غير متصل"}`}
                >
                  {st.map((x: any) => (
                    <option key={x.id} value={x.id}>
                      {x.label}
                      {" · " + (status[x.health] ?? "غير متاح")}
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </select>
          {isOtcPair ? (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-fuchsia-500/15 text-fuchsia-300">
              OTC · Quotex
            </span>
          ) : (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300">سوق حي</span>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(meta.data?.frames ?? Object.keys(FRAME_LABEL)).map((f: string) => (
            <button
              key={f}
              onClick={() => {
                analyze.reset();
                setFrame(f);
              }}
              disabled={busy}
              className={`px-3 py-1.5 rounded-xl text-[13px] border transition-colors ${frame === f ? "bg-orange-500 border-orange-400 text-black font-bold" : "border-white/10 text-white/70 bg-white/[0.03]"}`}
            >
              {FRAME_LABEL[f] ?? f}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2 text-sm">
          {[false, true].map((mode) => (
            <button
              key={String(mode)}
              disabled={busy}
              onClick={() => {
                analyze.reset();
                setAI(mode);
                if (!mode) setDurationBy("frame");
              }}
              className={
                "rounded-xl p-2 " +
                (useAI === mode
                  ? "bg-orange-500/20 text-orange-300 border border-orange-400/60"
                  : "bg-white/5 text-white/60")
              }
            >
              {mode ? "فني + تأكيد AI" : "فني فقط"}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 text-[12px]">
          <span className="text-white/50">مدة الصفقة:</span>
          {(["frame", "ai"] as const).map((m) => (
            <button
              key={m}
              onClick={() => {
                analyze.reset();
                setDurationBy(m);
              }}
              disabled={busy || (!useAI && m === "ai")}
              className={`disabled:opacity-30 px-2.5 py-1 rounded-lg border ${durationBy === m ? "border-orange-400/70 text-orange-300 bg-orange-500/10" : "border-white/10 text-white/60"}`}
            >
              {m === "frame" ? "مثل الفريم" : "يحددها AI (1–7 شموع)"}
            </button>
          ))}
        </div>
      </div>

      {/* status / result card */}
      <AnimatePresence mode="wait">
        {busy ? (
          <motion.div
            key="busy"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="rounded-3xl border border-white/10 bg-gradient-to-br from-orange-500/15 to-transparent p-5 flex items-center gap-4"
          >
            <div className="w-14 h-14 rounded-full border-2 border-orange-400/60 flex items-center justify-center">
              <Sparkles className="w-7 h-7 text-orange-400 animate-spin [animation-duration:3s]" />
            </div>
            <div>
              <div className="text-xl font-bold">جارٍ التحليل…</div>
              <div className="text-[12px] text-white/60">فحص الشموع والمستويات وتوافق الفريمات</div>
            </div>
          </motion.div>
        ) : trade ? (
          <motion.div
            key={`r${trade.id}`}
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            className={`relative overflow-hidden rounded-3xl border p-5 ${neutral ? "border-white/15 bg-gradient-to-br from-white/[0.06] to-transparent" : up ? "border-emerald-400/40 bg-gradient-to-br from-emerald-500/25 to-transparent" : "border-red-400/40 bg-gradient-to-br from-red-500/25 to-transparent"}`}
          >
            {!neutral && <Spark data={res?.spark ?? []} up={up} />}
            <div className="relative flex items-center gap-4">
              <div
                className={`w-16 h-16 rounded-full flex items-center justify-center ${neutral ? "bg-white/15" : up ? "bg-emerald-500" : "bg-red-500"}`}
              >
                {neutral ? (
                  <MinusCircle className="w-8 h-8 text-white/70" />
                ) : up ? (
                  <TrendingUp className="w-8 h-8 text-black" />
                ) : (
                  <TrendingDown className="w-8 h-8 text-black" />
                )}
              </div>
              <div className="flex-1">
                {neutral ? (
                  <>
                    <div className="text-3xl font-black text-white/80">محايد</div>
                    <div className="text-[12px] text-white/60">لم تكتمل الشروط</div>
                  </>
                ) : (
                  <>
                    <div className={`text-3xl font-black ${up ? "text-emerald-300" : "text-red-300"}`}>
                      {up ? "صاعد" : "هابط"} <span className="text-lg opacity-70">{up ? "HIGHER" : "LOWER"}</span>
                    </div>
                    <div className="text-[12px] text-white/70">
                      {expired ? "انتهت الصلاحية" : "للمتابعة التجريبية · " + fmtDur(trade.durationSec)}
                    </div>
                  </>
                )}
              </div>
            </div>
            {cons && (
              <div
                className={`relative mt-3 rounded-xl p-2 text-center text-[12px] ${neutral ? "bg-white/5 text-white/70" : "bg-black/25"}`}
              >
                <b>
                  {res?.pairLabel} · {trade.source}
                </b>
                <span className="mx-1 text-white/30">|</span>
                الفريمات:{" "}
                {cons.lowerFrame
                  ? `${FRAME_LABEL[cons.lowerFrame] ?? cons.lowerFrame} ${dirWord(cons.lowerDir)} · `
                  : ""}
                {FRAME_LABEL[trade.frame] ?? trade.frame} {dirWord(cons.frameDir)}
                {cons.higherFrame
                  ? ` · ${FRAME_LABEL[cons.higherFrame] ?? cons.higherFrame} ${dirWord(cons.higherDir)}`
                  : ""}
              </div>
            )}
            <div className="relative mt-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-black/25 p-2">
                <div className="text-[10px] text-white/50">السعر</div>
                <div className="font-mono text-sm">{trade.entry.toFixed(dec)}</div>
              </div>
              <div className="rounded-xl bg-black/25 p-2">
                <div className="text-[10px] text-white/50">
                  {neutral ? "فريم التحليل" : expired ? "انتهت" : "المتبقي"}
                </div>
                <div className="font-mono text-sm">
                  {neutral ? fmtDur(trade.frameSec) : mmss(trade.expiryAt - now)}
                </div>
              </div>
              <div className="rounded-xl bg-black/25 p-2">
                <div className="text-[10px] text-white/50">استيفاء شروط الإجماع</div>
                <div className="font-mono text-sm">{neutral ? "غير مكتمل" : "مكتمل ✓"}</div>
              </div>
            </div>
            {trade.readings.some((x) => x.key.startsWith("m_")) && (
              <div className="relative mt-3 space-y-1.5">
                <div className="grid grid-cols-2 gap-2">
                  {["m_claude", "m_gemini"].map((k) => {
                    const r = trade.readings.find((x) => x.key === k);
                    if (!r) return null;
                    return (
                      <div
                        key={k}
                        className={`rounded-xl px-2.5 py-1.5 text-[12px] border ${r.lean > 0 ? "border-emerald-400/40 bg-emerald-500/10" : r.lean < 0 ? "border-red-400/40 bg-red-500/10" : "border-white/10 bg-black/20"}`}
                      >
                        <div className="font-bold">
                          {r.lean > 0 ? "↑ " : r.lean < 0 ? "↓ " : ""}
                          {r.label}
                        </div>
                        <div className="text-white/65 text-[11px] leading-snug">{r.value}</div>
                      </div>
                    );
                  })}
                </div>
                {(() => {
                  const a = trade.readings.find((x) => x.key === "m_agree");
                  return a ? (
                    <div
                      className={`text-center text-[12px] font-bold rounded-lg py-1 ${a.value.startsWith("اتفاق") ? "bg-emerald-500/15 text-emerald-200" : a.value.startsWith("خلاف") ? "bg-amber-500/15 text-amber-200" : "bg-white/5 text-white/60"}`}
                    >
                      {a.value}
                    </div>
                  ) : null;
                })()}
              </div>
            )}
            {!neutral && expired && (
              <div className="relative mt-3 rounded-xl bg-black/30 p-2.5 text-center text-[13px] text-white/70">
                انتهى الوقت المقترح. أعد التحليل لقراءة الوضع الحالي.
              </div>
            )}
            <p className="relative mt-3 text-[12px] leading-relaxed text-white/75">{trade.reason}</p>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {analyze.error && (
        <div className="rounded-2xl border border-red-400/30 bg-red-500/10 p-3 text-[13px] text-red-200">
          {analyze.error.message}
        </div>
      )}

      {/* readings */}
      {(busy || trade) && (
        <div>
          <div className="flex items-center justify-between text-[12px] text-white/50 mb-2">
            <span>القراءات · {res?.pairLabel ?? pair}</span>
            <span>
              {revealed} من {PLACEHOLDER.length}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {PLACEHOLDER.map((p, i) => {
              const r = trade?.readings.find((x) => x.key === p.key);
              return <ReadingTile key={p.key} k={p.key} label={p.label} r={r} shown={!!trade && revealed > i} />;
            })}
          </div>
        </div>
      )}

      {trade && (
        <section className="rounded-2xl border border-sky-400/20 bg-sky-400/5 p-3 space-y-3">
          <h2 className="font-bold text-sky-200 text-sm">شروط الاستراتيجيات</h2>
          {res.routes?.map((r: any) => (
            <details key={r.name} className="border-b border-white/10 pb-2 text-xs">
              <summary className="cursor-pointer">
                <span className={r.dir ? "text-emerald-300" : "text-white/80"}>{r.name}</span>
                <span className="float-left font-mono">
                  {r.total - r.failed.length}/{r.total}
                </span>
              </summary>
              <p className="mt-2 text-white/60">
                {r.failed.length ? "بانتظار " + r.failed.join(" · ") : "اكتمل النمط، ويخضع لشروط الفريمات والسعر"}
              </p>
            </details>
          ))}
          <div className="text-xs text-white/70">
            ستوكاستيك 3/5/8/13 · {res.osc?.stochValues?.join(" / ")}
            <br />
            كفاءة الحركة {res.pressure?.efficiency.toFixed(2)} · تغير الضغط {res.pressure?.acceleration.toFixed(2)}
            {res.pressure?.stalled ? " · نشاط بلا تقدم" : ""}
            <p className="text-white/40 mt-1">قياس من تحديثات السعر فقط</p>
          </div>
          {res.levels?.length > 0 && (
            <details className="text-xs">
              <summary>المستويات والقنوات</summary>
              {res.levels.map((z: any, i: number) => (
                <div key={i} className="pt-2 text-white/70">
                  <b dir="ltr">{z.price.toFixed(dec)}</b> ·{" "}
                  {z.frames
                    .map((n: number) => FRAME_LABEL[n < 60 ? n + "s" : n / 60 + "m"] ?? n / 60 + "د")
                    .join(" / ")}
                  · {z.touches} لمسات · ارتداد {z.reaction.toFixed(1)} ATR {z.line ? " · خط مائل" : ""}
                  {z.flipped ? " · تبدّل الجانب" : ""}
                </div>
              ))}
            </details>
          )}
        </section>
      )}
      <button
        onClick={run}
        disabled={busy || !!closed}
        className="w-full h-14 rounded-2xl bg-orange-500 text-black text-lg font-black disabled:opacity-50 flex items-center justify-center gap-2 active:scale-[0.99]"
      >
        {busy ? (
          <>
            <Loader2 className="w-5 h-5 animate-spin" />
            جارٍ الفحص…
          </>
        ) : trade ? (
          <>
            <RefreshCw className="w-5 h-5" />
            إشارة جديدة
          </>
        ) : (
          <>
            <Sparkles className="w-5 h-5" />
            حلّل الآن
          </>
        )}
      </button>
      <p className="text-[11px] text-white/40 text-center leading-relaxed">
        يجب اكتمال شروط استراتيجية واحدة على الأقل واتفاق الفريمات المجاورة. عند 5 ثوانٍ يُفحص الأعلى فقط. تأكيد AI
        يشترط موافقة جميع النماذج المفعّلة. النتائج تجريبية.
      </p>
    </div>
  );
}
function ScanTab({
  onPick,
  market,
  setMarket,
}: {
  onPick: (pair: string, frame: string) => void;
  market: Market;
  setMarket: (m: Market) => void;
}) {
  const [frame, setFrame] = useState("1m");
  const q = trpc.tradingAnalysis.signalBotScan.useQuery(
    { frame, market },
    { refetchInterval: 2500, retry: false },
  );
  const d = q.data as any;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const rows = (q.isError ? [] : (d?.rows ?? [])).filter((x: any) => x.until > now);
  const [seen, setSeen] = useState<string[] | null>(null);
  useEffect(() => {
    if (!d) return;
    const ids = rows.map((x: any) => [market, frame, x.pair, x.barTime].join("/"));
    if (seen && ids.some((id: string) => !seen.includes(id))) navigator.vibrate?.(120);
    setSeen(ids);
  }, [d?.at]);
  return (
    <div className="space-y-3">
      <MarketToggle value={market} onChange={setMarket} />
      <div className="flex flex-wrap gap-1.5">
        {Object.keys(FRAME_LABEL).map((f) => (
          <button
            key={f}
            onClick={() => setFrame(f)}
            className={`px-3 py-1.5 rounded-xl text-[13px] border ${frame === f ? "bg-orange-500 border-orange-400 text-black font-bold" : "border-white/10 text-white/70 bg-white/[0.03]"}`}
          >
            {FRAME_LABEL[f]}
          </button>
        ))}
      </div>
      {q.error && <p className="text-amber-200">{q.error.message}</p>}
      {d?.stats ? (
        <>
          <div className="grid grid-cols-3 gap-2 text-center">
            {Object.entries({
              متاح: d.stats.available,
              "تم فحصه": d.stats.checked,
              "مؤهل الآن": rows.length,
              تجميع: d.stats.waiting,
              متأخر: d.stats.stale,
              مغلق: d.stats.closed,
              "حالة مجهولة": d.stats.unknown,
            }).map(([k, v]) => (
              <div key={k} className="rounded-xl bg-white/5 py-3 text-[11px] text-white/60">
                {k}
                <b className="block text-lg text-white">{String(v)}</b>
              </div>
            ))}
          </div>
          {market !== "live" && !d.bridge && (
            <p className="text-sm text-amber-200">بث Quotex غير متصل. افتح صفحة المنصة لاستقبال أسعار OTC.</p>
          )}
          {d.stats.errors > 0 && <p className="text-xs text-amber-300">تعذّر فحص {d.stats.errors} من الأزواج</p>}
          {rows.length === 0 && (
            <p className="p-5 text-center text-sm text-white/60">
              {d.stats.checked ? "لم تكتمل شروط فرصة الآن" : "بانتظار بيانات صالحة للتحليل"}
            </p>
          )}
          {rows.map((r: any) => (
            <button
              key={r.pair}
              onClick={() => onPick(r.pair, frame)}
              className="block w-full rounded-2xl p-4 text-right bg-white/5 border border-white/10"
            >
              <span className="float-left font-mono">{r.price.toFixed(r.decimals)}</span>
              <b>{r.label}</b>
              <div className="mt-2 text-sm">
                {r.direction === "HIGHER" ? (
                  <b className="text-emerald-300">↑ صاعد</b>
                ) : (
                  <b className="text-red-300">↓ هابط</b>
                )}{" "}
                · {r.strategy}
              </div>
            </button>
          ))}
          <p className="text-xs text-white/45">
            المسح الفني يتطلب تأكيد الفريمات. اضغط لإعادة التقييم بالأسعار الحالية وفق إعدادات اليدوي.
          </p>
        </>
      ) : (
        q.isLoading && <p>جارٍ المسح…</p>
      )}
    </div>
  );
}
function SuperTab({
  onPick,
  market,
  setMarket,
}: {
  onPick: (pair: string, frame: string) => void;
  market: Market;
  setMarket: (m: Market) => void;
}) {
  const q = trpc.tradingAnalysis.signalBotSuper.useQuery({ market }, { refetchInterval: 1500 });
  const d = q.data as any;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const [seen, setSeen] = useState<Set<number>>(new Set());
  useEffect(() => {
    const ids: number[] = (d?.signals ?? [])
      .filter((x: any) => !x.expired && x.expiryAt > Date.now())
      .map((x: any) => x.tradeId);
    const fresh = ids.filter((i) => !seen.has(i));
    if (fresh.length && seen.size > 0) {
      try {
        navigator.vibrate?.([200, 100, 200]);
      } catch {
        /* no vibration */
      }
    }
    if (fresh.length) setSeen(new Set(ids));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.signals?.length, d?.signals?.[0]?.tradeId]);
  const disconnected = q.isError || (q.dataUpdatedAt > 0 && now - q.dataUpdatedAt > 5000);
  const live = (disconnected ? [] : (d?.signals ?? [])).filter((x: any) => !x.expired && x.expiryAt > now);
  const done = (d?.signals ?? []).filter((x: any) => x.expired || x.expiryAt <= now);
  const Card = ({ x }: { x: any }) => {
    const up = x.direction === "HIGHER";
    const left = x.expired ? 0 : x.expiryAt - now;
    return (
      <div
        className={`rounded-2xl border p-3 space-y-2 ${up ? "border-emerald-400/50 bg-emerald-500/10" : "border-red-400/50 bg-red-500/10"}`}
      >
        <div className="flex items-center gap-2">
          <span
            className={`text-[11px] font-black px-2 py-0.5 rounded-lg ${up ? "bg-emerald-500 text-black" : "bg-red-500 text-black"}`}
          >
            SUPER
          </span>
          <span className="font-bold">{x.label}</span>
          <span className={`font-black ${up ? "text-emerald-300" : "text-red-300"}`}>
            {up ? "صاعد ↑" : "هابط ↓"}
          </span>
          <span className="mr-auto font-mono text-[12px] text-white/70">
            {left > 0 ? `${Math.ceil(left / 1000)}ث` : ""}
          </span>
        </div>
        <div className="text-[12px] text-white/70">
          دخول {x.entry?.toFixed(x.decimals)} · فريم الدخول <b>{FRAME_LABEL[x.entryFrame] ?? x.entryFrame}</b> ·{" "}
          {x.agree}/{x.total} فريمات · اندماج أساسي {x.strongest}/4
        </div>
        <div className="flex flex-wrap gap-1">
          {x.frames.map((f: any) => (
            <span
              key={f.frame}
              className={`text-[10px] px-1.5 py-0.5 rounded ${f.score > 0 ? "bg-emerald-500/25 text-emerald-200" : f.score < 0 ? "bg-red-500/25 text-red-200" : "bg-white/5 text-white/35"}`}
            >
              {FRAME_LABEL[f.frame] ?? f.frame} {f.score > 0 ? "+" : ""}
              {f.score}
            </span>
          ))}
        </div>
        {x.confluence ? (
          <div className="text-[11px] text-sky-200/85">
            صافي التأكيد: {x.confluence} ({x.confNet > 0 ? "+" : ""}
            {x.confNet}/4)
          </div>
        ) : (
          <div className="text-[11px] text-white/40">
            بلا تأكيد إضافي ({x.confNet > 0 ? "+" : ""}
            {x.confNet}/4)
          </div>
        )}
        {left <= 0 && <div className="text-[12px] text-white/50">انتهت الصلاحية</div>}
        {left > 0 && (
          <button
            onClick={() => onPick(x.pair, x.entryFrame)}
            className="w-full h-9 rounded-xl bg-white/10 text-[13px] font-bold"
          >
            إعادة التحليل اليدوي
          </button>
        )}
      </div>
    );
  };
  return (
    <div className="space-y-3">
      <MarketToggle value={market} onChange={setMarket} />
      <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[12px] text-amber-100 leading-relaxed">
        <b>SUPER SIGNALS</b> · تجريبي · 5 من 8 فريمات و3 أصوات أساسية من 4 على أقصر فريم مؤهل، مع غياب معارضة
        استراتيجيات التأكيد. الفريمات 5 و15 و30 ثانية و1 و2 و3 و5 و15 دقيقة.
        <div className="mt-2">
          أسعار حديثة {d?.state?.scannedPairs ?? "…"} · بيانات مكتملة {d?.state?.readyPairs ?? "…"} · آخر فحص{" "}
          {d?.state?.lastRun ? Math.max(0, Math.round((now - d.state.lastRun) / 1000)) + " ث" : "—"}
        </div>
        <div className="mt-2">
          {d?.telegram ? "ربط تلغرام · " + d.delivery?.market : "تلغرام غير متصل"} · آخر إرسال{" "}
          {d?.delivery?.lastSent
            ? new Date(d.delivery.lastSent).toLocaleTimeString() + " · " + d.delivery.latencyMs + " ms"
            : "—"}
        </div>
        {d?.delivery?.error && <p>{d.delivery.error}</p>}
        <p className="mt-1 text-white/60">
          الفلتر هنا للعرض. لتغيير سوق تلغرام أرسل للبوت <bdi dir="ltr">/super_market otc</bdi> أو بدّل otc إلى
          live أو all.
        </p>
      </div>
      {q.isLoading && (
        <div className="flex justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-white/50" />
        </div>
      )}
      {disconnected && (
        <div role="alert" className="text-sm text-amber-200">
          تأخر التحديث، أُخفيت الإشارات الحيّة حتى عودة الاتصال.
        </div>
      )}
      {live.length > 0 && <div className="text-[12px] font-bold text-amber-300">إشارات حيّة الآن</div>}
      {live.map((x: any) => (
        <Card key={x.tradeId} x={x} />
      ))}
      {!disconnected && d && live.length === 0 && (
        <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-4 text-center text-[13px] text-white/45">
          لا إشارة SUPER الآن — الشرط صارم، وتظهر هنا تلقائياً مع اهتزاز حين تتحقق.
        </div>
      )}
      {done.length > 0 && <div className="text-[12px] font-bold text-white/50 pt-1">آخر إشارات SUPER</div>}
      {done.slice(0, 15).map((x: any) => (
        <Card key={x.tradeId} x={x} />
      ))}
    </div>
  );
}

/** Signal log — the record of signals the bot gave (no win/loss: the user enters at their own time). */
function TodayTab() {
  const [scope, setScope] = useState<"today" | "all">("today");
  const q = trpc.tradingAnalysis.signalBotLog.useQuery({ scope }, { refetchInterval: 15000 });
  const s = q.data as any;
  const trades: Trade[] = s?.trades ?? [];
  const providerTag = (p: string) =>
    p === "super"
      ? "SUPER"
      : p === "claude+gemini"
        ? "Claude+Gemini"
        : p === "claude"
          ? "Claude"
          : p === "gemini"
            ? "Gemini"
            : "فني";
  const scoreOf = (t: Trade, key: string) => {
    const r = t.readings?.find((x) => x.key === key);
    return r ? parseInt(r.value, 10) || 0 : null;
  };
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        {(["today", "all"] as const).map((x) => (
          <button
            key={x}
            onClick={() => setScope(x)}
            className={`flex-1 h-9 rounded-xl text-[13px] border ${scope === x ? "border-orange-400/70 text-orange-300 bg-orange-500/10" : "border-white/10 text-white/60"}`}
          >
            {x === "today" ? "اليوم (UTC)" : "آخر 80 إشارة"}
          </button>
        ))}
      </div>
      <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3 text-[12px] text-white/60 leading-relaxed">
        آخر الإشارات اليدوية · سجل SUPER في تبويبه — <b>بلا نسب ربح/خسارة</b>. أنت تدخل بوقتك الخاص (قد تدخل على
        فريم 3د بعد دقيقة أو دقيقتين)، فالإحصاء بزمن انتهاء ثابت لا يعبّر عن تداولك. استعمل الإشارة كدليل اتجاه
        ولحظة.
      </div>
      {!s ? (
        <div className="flex justify-center py-10">
          <Loader2 className="w-6 h-6 animate-spin text-white/50" />
        </div>
      ) : (
        <div className="space-y-1.5">
          {trades.map((t: Trade) => {
            const fcore = scoreOf(t, "f_score"),
              ccore = scoreOf(t, "c_score");
            const up = t.direction === "HIGHER";
            return (
              <div
                key={t.id}
                className="flex items-center gap-2 rounded-xl border border-white/5 bg-white/[0.03] px-3 py-2 text-[12px]"
              >
                {up ? (
                  <TrendingUp className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <TrendingDown className="w-4 h-4 text-red-400 shrink-0" />
                )}
                <span className="font-semibold">{t.pair}</span>
                <span className={`font-bold ${up ? "text-emerald-300" : "text-red-300"}`}>
                  {up ? "صاعد" : "هابط"}
                </span>
                <span className="text-white/45">{FRAME_LABEL[t.frame] ?? t.frame}</span>
                {fcore != null && (
                  <span className="text-[10px] px-1 rounded bg-violet-500/20 text-violet-200">
                    {fcore > 0 ? "+" : ""}
                    {fcore}
                  </span>
                )}
                {ccore != null && ccore !== 0 && (
                  <span className="text-[10px] px-1 rounded bg-sky-500/20 text-sky-200">
                    ت{ccore > 0 ? "+" : ""}
                    {ccore}
                  </span>
                )}
                <span className="text-white/35 mr-auto text-[11px]">{providerTag(t.provider)}</span>
                <span className="text-white/40 font-mono text-[11px]">
                  {new Date(t.entryAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  })}
                </span>
              </div>
            );
          })}
          {trades.length === 0 && <div className="text-center text-[13px] text-white/40 py-6">لا إشارات بعد</div>}
        </div>
      )}
    </div>
  );
}

export default function SignalBot() {
  const [tab, setTab] = useState<"signal" | "super" | "scan" | "today">("signal");
  const [preset, setPreset] = useState<Preset>(null);
  // shared across SUPER + فرص الآن so switching tabs keeps your choice (persisted per device)
  const [market, setMarket] = useState<Market>(() => {
    try {
      return (localStorage.getItem("hayo_bot_market") as Market) || "all";
    } catch {
      return "all";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("hayo_bot_market", market);
    } catch {
      /* ignore */
    }
  }, [market]);
  const title = useMemo(
    () =>
      tab === "signal"
        ? "الإشارة"
        : tab === "super"
          ? "SUPER SIGNALS"
          : tab === "scan"
            ? "فرص الآن"
            : "سجل الإشارات",
    [tab],
  );
  const pick = (pair: string, frame: string) => {
    setPreset((p) => ({ pair, frame, n: (p?.n ?? 0) + 1 }));
    setTab("signal");
  };
  // Browser auto-translate (Chrome/Google Translate) rewrites text nodes behind React's back;
  // the next live update (countdown, result, readings) then crashes with
  // "NotFoundError: Failed to execute 'insertBefore' on 'Node'". The page is already Arabic,
  // so translation is switched off while the bot is open (restored on leave).
  useEffect(() => {
    const html = document.documentElement;
    const prevAttr = html.getAttribute("translate");
    const hadClass = html.classList.contains("notranslate");
    html.setAttribute("translate", "no");
    html.classList.add("notranslate");
    const meta = document.createElement("meta");
    meta.name = "google";
    meta.content = "notranslate";
    document.head.appendChild(meta);
    return () => {
      if (prevAttr === null) html.removeAttribute("translate");
      else html.setAttribute("translate", prevAttr);
      if (!hadClass) html.classList.remove("notranslate");
      meta.remove();
    };
  }, []);
  return (
    <div dir="rtl" translate="no" className="notranslate min-h-[100dvh] bg-[#0b0b0d] text-white flex flex-col">
      <header className="sticky top-0 z-10 bg-[#0b0b0d]/90 backdrop-blur border-b border-white/5">
        <div className="max-w-md mx-auto h-14 px-4 flex items-center gap-3">
          <Link href="/trading" className="text-white/70 flex items-center gap-1 text-[13px]">
            <ArrowRight className="w-4 h-4" />
            رجوع
          </Link>
          <div className="flex-1 text-center">
            <div className="font-bold text-[15px] leading-tight">بوت الإشارات</div>
            <div className="text-[10px] text-white/40">HAYO · تجريبي · حي وOTC</div>
          </div>
          <div className="w-12" />
        </div>
      </header>
      <main className="flex-1 w-full max-w-md mx-auto px-4 py-4 pb-24">
        <h1 className="text-2xl font-black mb-3">{title}</h1>
        {/* SignalTab stays mounted so a running countdown survives a tab switch */}
        <div className={tab === "signal" ? "" : "hidden"}>
          <SignalTab preset={preset} />
        </div>
        {tab === "scan" && <ScanTab onPick={pick} market={market} setMarket={setMarket} />}
        {tab === "super" && <SuperTab onPick={pick} market={market} setMarket={setMarket} />}
        {tab === "today" && <TodayTab />}
      </main>
      <nav
        className="fixed bottom-0 inset-x-0 bg-[#0b0b0d]/95 backdrop-blur border-t border-white/5"
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        <div className="max-w-md mx-auto grid grid-cols-4 h-16">
          {(
            [
              ["signal", "الإشارة", Zap],
              ["super", "SUPER", Sparkles],
              ["scan", "فرص الآن", Radio],
              ["today", "السجل", CalendarDays],
            ] as const
          ).map(([k, label, Icon]) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={`flex flex-col items-center justify-center gap-1 text-[12px] ${tab === k ? "text-orange-400" : "text-white/50"}`}
            >
              <Icon className="w-5 h-5" />
              {label}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}
