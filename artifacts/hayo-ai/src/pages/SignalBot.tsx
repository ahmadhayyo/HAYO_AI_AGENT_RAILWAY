/**
 * Signal Bot — mobile-first binary-options signal page on LIVE pairs.
 * Route: /trading/bot  (opened from the markets page)
 * Pick pair + frame → 8 readings → Claude picks صاعد / هابط (+ optional expiry) →
 * enter immediately → the server settles the trade on the real tick at expiry.
 * "اليوم" shows the bot's real journal: win rate vs breakeven and longest loss streak.
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import { trpc } from "@/lib/trpc";
import {
  ArrowRight, TrendingUp, TrendingDown, Loader2, Activity, Layers, MoveVertical, Zap, Globe2,
  LineChart, Crosshair, Gauge, RefreshCw, Sparkles, CalendarDays, Radio, MinusCircle,
} from "lucide-react";

type Reading = { key: string; label: string; value: string; lean: -1 | 0 | 1 };
type Trade = {
  id: number; pair: string; frame: string; frameSec: number; durationSec: number; direction: "HIGHER" | "LOWER";
  confidence: number; entry: number; entryAt: number; expiryAt: number; exitPrice: number | null;
  status: "open" | "win" | "loss" | "tie" | "void"; approx: boolean; provider: string; reason: string;
  readings: Reading[]; durationBy: "frame" | "ai";
};

const ICONS: Record<string, any> = {
  trend: TrendingUp, level: Layers, move: MoveVertical, momentum: Zap, session: Globe2, ema: LineChart, atLevel: Crosshair, rsi: Gauge,
};
const PLACEHOLDER: { key: string; label: string }[] = [
  { key: "trend", label: "الاتجاه" }, { key: "level", label: "الدعم / المقاومة" }, { key: "move", label: "الحركة" },
  { key: "momentum", label: "الزخم" }, { key: "session", label: "الجلسة" }, { key: "ema", label: "EMA متكيّف" },
  { key: "atLevel", label: "السعر عند مستوى" }, { key: "rsi", label: "RSI" },
];
const FRAME_LABEL: Record<string, string> = { "5s": "5 ث", "10s": "10 ث", "15s": "15 ث", "30s": "30 ث", "1m": "1 د", "2m": "2 د", "3m": "3 د", "5m": "5 د", "15m": "15 د" };

type Market = "all" | "live" | "otc";
const MARKETS: readonly [Market, string][] = [["all", "الكل"], ["live", "حي"], ["otc", "OTC"]];
function MarketToggle({ value, onChange }: { value: Market; onChange: (m: Market) => void }) {
  return (
    <div className="flex gap-1.5">
      {MARKETS.map(([k, label]) => (
        <button key={k} onClick={() => onChange(k)}
          className={`flex-1 h-9 rounded-xl text-[13px] border ${value === k ? (k === "otc" ? "border-fuchsia-400/70 text-fuchsia-300 bg-fuchsia-500/10 font-bold" : "border-orange-400/70 text-orange-300 bg-orange-500/10 font-bold") : "border-white/10 text-white/60"}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

const fmtDur = (s: number) => (s < 60 ? `${s} ثانية` : s % 60 === 0 ? `${s / 60} دقيقة` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} د`);
const mmss = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

function Spark({ data, up }: { data: number[]; up: boolean }) {
  if (data.length < 2) return null;
  const min = Math.min(...data), max = Math.max(...data), r = max - min || 1;
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * 100},${30 - ((v - min) / r) * 28 - 1}`).join(" ");
  return (
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" className="absolute inset-x-0 bottom-0 h-12 w-full opacity-40">
      <polyline points={pts} fill="none" stroke={up ? "#34d399" : "#f87171"} strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function ReadingTile({ r, label, k, shown }: { r?: Reading; label: string; k: string; shown: boolean }) {
  const Icon = ICONS[k] ?? Activity;
  const color = !r ? "text-white/40" : r.lean > 0 ? "text-emerald-300" : r.lean < 0 ? "text-red-300" : "text-white/70";
  return (
    <div className={`rounded-2xl border p-3 min-h-[68px] transition-colors ${shown ? "border-white/10 bg-white/[0.04]" : "border-white/5 bg-white/[0.02]"}`}>
      <div className="flex items-center gap-2 text-[13px] font-semibold text-white/85">
        <Icon className="w-4 h-4 text-white/60 shrink-0" />
        <span className="truncate">{r?.label ?? label}</span>
      </div>
      <div className={`mt-1 text-[12px] leading-snug ${color}`}>
        {shown && r ? r.value : <span className="inline-flex gap-1 text-white/30"><span className="animate-pulse">•</span><span className="animate-pulse [animation-delay:150ms]">•</span><span className="animate-pulse [animation-delay:300ms]">•</span></span>}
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
  const [revealed, setRevealed] = useState(0);
  const analyze = trpc.tradingAnalysis.signalBotAnalyze.useMutation();
  const res = analyze.data as any;
  const trade: Trade | undefined = res?.trade;
  const expired = !!trade && now >= trade.expiryAt;

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!trade) { setRevealed(0); return; }
    setRevealed(0);
    let i = 0; const t = setInterval(() => { i++; setRevealed(i); if (i >= 8) clearInterval(t); }, 110);
    return () => clearInterval(t);
  }, [trade?.id]);

  const run = () => { analyze.reset(); analyze.mutate({ pair, frame, durationBy }); };
  // a pair picked in "فرص الآن" arrives here and is analysed at once
  useEffect(() => {
    if (!preset) return;
    setPair(preset.pair); setFrame(preset.frame);
    analyze.reset(); analyze.mutate({ pair: preset.pair, frame: preset.frame, durationBy });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset?.n]);
  const busy = analyze.isPending;
  const crypto: string[] = (meta.data as any)?.crypto ?? ["BTCUSD", "ETHUSD"];
  const fxClosed = !!meta.data && !meta.data.marketOpen;
  const isOtcPair = pair.endsWith("_OTC");
  const otc = (meta.data as any)?.otc as { configured: boolean; status: string; lastError: string } | undefined;
  const otcLive = otc?.status === "authorized";
  // opened as the panel inside the Quotex page (userscript): the bridge is already installed there
  const inQx = useMemo(() => { try { return window.self !== window.top || /[?&]inqx=1/.test(window.location.search); } catch { return true; } }, []);
  const closed = (fxClosed && !crypto.includes(pair) && !isOtcPair) || (isOtcPair && !otcLive);
  // weekend: start on a crypto pair so the bot can be used right away
  useEffect(() => { if (fxClosed && !crypto.includes(pair)) setPair("BTCUSD"); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [fxClosed]);
  const neutral = !!res?.neutral;
  const up = res?.signal === "HIGHER";
  const dec = res?.decimals ?? 5;
  const showResult = !!trade && revealed >= 8;
  const cons = res?.consensus as { agree: number; oppose: number; lowerFrame: string | null; higherFrame: string | null; lowerDir: number | null; higherDir: number | null } | undefined;
  const dirWord = (d: number | null | undefined) => (d === 1 ? "صاعد" : d === -1 ? "هابط" : d == null ? "—" : "محايد");

  return (
    <div className="space-y-3">
      {isOtcPair && !otcLive && inQx && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[12px] text-amber-100 leading-relaxed flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          <div>يعيد الاتصال بصفحة Quotex تلقائياً… أبقِ الشاشة مضاءة وصفحة Quotex في الواجهة. لا حاجة لإعادة التثبيت.</div>
        </div>
      )}
      {isOtcPair && !otcLive && !inQx && (
        <div className="rounded-2xl border border-fuchsia-400/30 bg-fuchsia-500/10 p-3 text-[12px] text-fuchsia-100 leading-relaxed space-y-2">
          <div className="font-bold text-[13px]">ربط أزواج OTC (Quotex)</div>
          <div>Quotex تقبل المتصفح فقط، لذلك يرسل متصفحك أسعار OTC إلى البوت. اختر طريقة:</div>
          <div className="rounded-xl bg-black/25 p-2 space-y-1">
            <div className="font-bold">⭐ تلقائي — مرة واحدة فقط (موبايل أو كمبيوتر)</div>
            <ol className="list-decimal pr-4 space-y-1">
              <li><b>موبايل أندرويد:</b> ثبّت متصفح <b>Firefox</b> ← القائمة ⋮ ← الإضافات ← ثبّت <b>Tampermonkey</b>. <b>كمبيوتر:</b> ثبّت إضافة Tampermonkey في Chrome.</li>
              <li>افتح هذا البوت في نفس المتصفح واضغط زر «تثبيت الربط التلقائي» ← <b>Install</b>.</li>
              <li>من الآن افتح Quotex (الحساب التجريبي) فقط: الربط يعمل وحده، ويظهر زر <b>🤖 البوت</b> داخل صفحة Quotex لتستعمل البوت دون مغادرتها.</li>
            </ol>
            {(otc as any)?.bridgeToken && (
              <a href={`/api/otc/u/${(otc as any).bridgeToken}/hayo-otc.user.js`} target="_blank" rel="noreferrer"
                className="block w-full h-10 leading-10 text-center rounded-xl bg-fuchsia-500 text-black font-bold">
                تثبيت الربط التلقائي
              </a>
            )}
          </div>
          <details className="rounded-xl bg-black/15 p-2">
            <summary className="cursor-pointer">يدوي — لصق في الكمبيوتر (كل مرة)</summary>
            <ol className="list-decimal pr-4 space-y-1 mt-1">
              <li>افتح Quotex في Chrome على الحساب التجريبي.</li>
              <li>اضغط «انسخ سكربت الربط» ثم في تبويب Quotex: <b>Ctrl+Shift+J</b> ← <b>Ctrl+V</b> ← <b>Enter</b>.</li>
            </ol>
            {(otc as any)?.bridgeToken && (
              <button
                onClick={() => {
                  fetch(`/api/otc/script/${(otc as any).bridgeToken}`).then(r => r.text())
                    .then(s => navigator.clipboard.writeText(s).then(() => { setCopied(true); setTimeout(() => setCopied(false), 4000); }).catch(() => window.prompt("انسخ السكربت:", s)));
                }}
                className="mt-2 w-full h-9 rounded-xl bg-white/10 font-bold">
                {copied ? "✓ تم النسخ — الصقه في تبويب Quotex" : "انسخ سكربت الربط"}
              </button>
            )}
          </details>
          <div className="text-fuchsia-200/60 text-[11px]">الحالة: {otc?.status === "authorized" ? "متصل" : "غير متصل"} · يتحدّث كل 15 ثانية. السكربت يقرأ الأسعار فقط ولا يفتح صفقات.</div>
        </div>
      )}
      {closed && !isOtcPair && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[13px] text-amber-200">
          سوق الفوركس مغلق الآن — يعمل من الأحد 21:00 إلى الجمعة 21:00 بتوقيت UTC.
          <div className="mt-2 flex gap-2">
            {crypto.map(c => (
              <button key={c} onClick={() => setPair(c)} className="px-3 py-1 rounded-lg bg-amber-400 text-black font-bold text-[12px]">جرّب {c.slice(0, 3)}/USD الآن (24/7)</button>
            ))}
          </div>
        </div>
      )}
      {fxClosed && !closed && (
        <div className="rounded-2xl border border-sky-400/30 bg-sky-500/10 p-2.5 text-[12px] text-sky-200">
          الفوركس مغلق — تعمل الآن على عملة رقمية (تتداول 24/7). النتائج تُسجَّل في نفس السجل.
        </div>
      )}

      {/* pair + frame */}
      <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3 space-y-3">
        <div className="flex items-center gap-2">
          <Radio className="w-4 h-4 text-emerald-400" />
          <select value={pair} onChange={e => setPair(e.target.value)} disabled={busy}
            className="flex-1 bg-transparent text-lg font-bold outline-none [&>option]:bg-zinc-900">
            <optgroup label="أسواق حية">
              {(meta.data?.pairs ?? [{ id: "EURUSD", label: "EUR/USD" }]).filter((p: any) => !p.id.endsWith("_OTC")).map((p: any) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </optgroup>
            {(["major", "exotic"] as const).map(kind => {
              const st: any[] = ((otc as any)?.state ?? []).filter((x: any) => (kind === "exotic") === !!x.exotic)
                .sort((a: any, b: any) => Number(b.open) - Number(a.open) || a.label.localeCompare(b.label));
              return (
                <optgroup key={kind} label={`${kind === "exotic" ? "OTC نادر (بلا شبيه في السوق الحي)" : "OTC · Quotex"}${otcLive ? "" : " — غير متصل"}`}>
                  {st.map((x: any) => <option key={x.id} value={x.id}>{x.label}{x.open ? "" : " — مغلق"}</option>)}
                </optgroup>
              );
            })}
          </select>
          {isOtcPair
            ? <span className="text-[11px] px-2 py-0.5 rounded-full bg-fuchsia-500/15 text-fuchsia-300">OTC · Quotex</span>
            : <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300">سوق حي</span>}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(meta.data?.frames ?? Object.keys(FRAME_LABEL)).map((f: string) => (
            <button key={f} onClick={() => setFrame(f)} disabled={busy}
              className={`px-3 py-1.5 rounded-xl text-[13px] border transition-colors ${frame === f ? "bg-orange-500 border-orange-400 text-black font-bold" : "border-white/10 text-white/70 bg-white/[0.03]"}`}>
              {FRAME_LABEL[f] ?? f}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 text-[12px]">
          <span className="text-white/50">مدة الصفقة:</span>
          {(["frame", "ai"] as const).map(m => (
            <button key={m} onClick={() => setDurationBy(m)} disabled={busy}
              className={`px-2.5 py-1 rounded-lg border ${durationBy === m ? "border-orange-400/70 text-orange-300 bg-orange-500/10" : "border-white/10 text-white/60"}`}>
              {m === "frame" ? "مثل الفريم" : "يحددها AI (1–7 شموع)"}
            </button>
          ))}
        </div>
      </div>

      {/* status / result card */}
      <AnimatePresence mode="wait">
        {busy || (trade && !showResult) ? (
          <motion.div key="busy" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="rounded-3xl border border-white/10 bg-gradient-to-br from-orange-500/15 to-transparent p-5 flex items-center gap-4">
            <div className="w-14 h-14 rounded-full border-2 border-orange-400/60 flex items-center justify-center">
              <Sparkles className="w-7 h-7 text-orange-400 animate-spin [animation-duration:3s]" />
            </div>
            <div>
              <div className="text-xl font-bold">جارٍ التحليل…</div>
              <div className="text-[12px] text-white/60">قراءة السعر الحي والمستويات ثم قرار Claude</div>
            </div>
          </motion.div>
        ) : trade ? (
          <motion.div key={`r${trade.id}`} initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }}
            className={`relative overflow-hidden rounded-3xl border p-5 ${neutral ? "border-white/15 bg-gradient-to-br from-white/[0.06] to-transparent" : up ? "border-emerald-400/40 bg-gradient-to-br from-emerald-500/25 to-transparent" : "border-red-400/40 bg-gradient-to-br from-red-500/25 to-transparent"}`}>
            {!neutral && <Spark data={res?.spark ?? []} up={up} />}
            <div className="relative flex items-center gap-4">
              <div className={`w-16 h-16 rounded-full flex items-center justify-center ${neutral ? "bg-white/15" : up ? "bg-emerald-500" : "bg-red-500"}`}>
                {neutral ? <MinusCircle className="w-8 h-8 text-white/70" /> : up ? <TrendingUp className="w-8 h-8 text-black" /> : <TrendingDown className="w-8 h-8 text-black" />}
              </div>
              <div className="flex-1">
                {neutral
                  ? <><div className="text-3xl font-black text-white/80">محايد</div><div className="text-[12px] text-white/60">لم تتفق كل المؤشرات — لا تدخل</div></>
                  : <><div className={`text-3xl font-black ${up ? "text-emerald-300" : "text-red-300"}`}>{up ? "صاعد" : "هابط"} <span className="text-lg opacity-70">{up ? "HIGHER" : "LOWER"}</span></div>
                    <div className="text-[12px] text-white/70">ادخل فوراً · مدة {fmtDur(trade.durationSec)}</div></>}
              </div>
            </div>
            {cons && (
              <div className={`relative mt-3 rounded-xl p-2 text-center text-[12px] ${neutral ? "bg-white/5 text-white/70" : "bg-black/25"}`}>
                <span className="font-bold">{neutral ? "الاتجاهات المحتسبة:" : "الإجماع:"}</span> {cons.agree} متفق · {cons.oppose} معارض{neutral ? " · شرط آخر لم يكتمل" : ""}
                <span className="mx-1 text-white/30">|</span>
                الفريمات: {cons.lowerFrame ? `${FRAME_LABEL[cons.lowerFrame] ?? cons.lowerFrame} ${dirWord(cons.lowerDir)} · ` : ""}{FRAME_LABEL[trade.frame] ?? trade.frame} {dirWord(res?.signal === "HIGHER" ? 1 : res?.signal === "LOWER" ? -1 : 0)}{cons.higherFrame ? ` · ${FRAME_LABEL[cons.higherFrame] ?? cons.higherFrame} ${dirWord(cons.higherDir)}` : ""}
              </div>
            )}
            <div className="relative mt-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-black/25 p-2"><div className="text-[10px] text-white/50">السعر</div><div className="font-mono text-sm">{trade.entry.toFixed(dec)}</div></div>
              <div className="rounded-xl bg-black/25 p-2"><div className="text-[10px] text-white/50">{neutral ? "المدة المقترحة" : expired ? "انتهت" : "المتبقي"}</div><div className="font-mono text-sm">{neutral ? fmtDur(trade.frameSec) : mmss(trade.expiryAt - now)}</div></div>
              <div className="rounded-xl bg-black/25 p-2"><div className="text-[10px] text-white/50">استيفاء شروط الإجماع</div><div className="font-mono text-sm">{neutral ? "غير مكتمل" : "مكتمل ✓"}</div></div>
            </div>
            {trade.readings.some(x => x.key.startsWith("m_")) && (
              <div className="relative mt-3 space-y-1.5">
                <div className="grid grid-cols-2 gap-2">
                  {["m_claude", "m_gemini"].map(k => {
                    const r = trade.readings.find(x => x.key === k);
                    if (!r) return null;
                    return (
                      <div key={k} className={`rounded-xl px-2.5 py-1.5 text-[12px] border ${r.lean > 0 ? "border-emerald-400/40 bg-emerald-500/10" : r.lean < 0 ? "border-red-400/40 bg-red-500/10" : "border-white/10 bg-black/20"}`}>
                        <div className="font-bold">{r.lean > 0 ? "↑ " : r.lean < 0 ? "↓ " : ""}{r.label}</div>
                        <div className="text-white/65 text-[11px] leading-snug">{r.value}</div>
                      </div>
                    );
                  })}
                </div>
                {(() => { const a = trade.readings.find(x => x.key === "m_agree"); return a ? (
                  <div className={`text-center text-[12px] font-bold rounded-lg py-1 ${a.value.startsWith("اتفاق") ? "bg-emerald-500/15 text-emerald-200" : a.value.startsWith("خلاف") ? "bg-amber-500/15 text-amber-200" : "bg-white/5 text-white/60"}`}>{a.value}</div>
                ) : null; })()}
              </div>
            )}
            {!neutral && expired && (
              <div className="relative mt-3 rounded-xl bg-black/30 p-2.5 text-center text-[13px] text-white/70">
                انتهى الوقت المقترح — ادخل بحسب توقيتك (البوت لا يحسب ربح/خسارة لأنك تدخل بوقت مختلف).
              </div>
            )}
            <p className="relative mt-3 text-[12px] leading-relaxed text-white/75">🤖 {trade.reason}</p>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {analyze.error && <div className="rounded-2xl border border-red-400/30 bg-red-500/10 p-3 text-[13px] text-red-200">{analyze.error.message}</div>}

      {/* readings */}
      {(busy || trade) && (
        <div>
          <div className="flex items-center justify-between text-[12px] text-white/50 mb-2">
            <span>القراءات · سوق حي</span>
            <span>{trade ? Math.min(revealed, 8) : 0} من 8</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {PLACEHOLDER.map((p, i) => {
              const r = trade?.readings.find(x => x.key === p.key);
              return <ReadingTile key={p.key} k={p.key} label={p.label} r={r} shown={!!trade && revealed > i} />;
            })}
          </div>
        </div>
      )}

      {/* measured fusion engines — the core of the decision */}
      {trade && showResult && trade.readings.some(x => x.key.startsWith("f_")) && (() => {
        const fs = trade.readings.find(x => x.key === "f_score");
        const sc = fs ? parseInt(fs.value, 10) || 0 : 0;
        return (
          <div className="rounded-2xl border border-violet-400/30 bg-violet-500/[0.06] p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-bold">محركات الاندماج (مقاسة)</span>
              <span className={`text-[12px] font-black px-2 py-0.5 rounded-lg ${Math.abs(sc) >= 2 ? "bg-violet-500 text-black" : "bg-white/10 text-white/70"}`}>
                {sc > 0 ? "+" : ""}{sc} / 4 {sc > 0 ? "↑" : sc < 0 ? "↓" : ""}
              </span>
            </div>
            {trade.readings.filter(x => x.key.startsWith("f_") && x.key !== "f_score").map(x => (
              <div key={x.key} className="flex items-start gap-2 text-[12px]">
                <span className={`mt-0.5 w-5 text-center font-black ${x.lean > 0 ? "text-emerald-300" : x.lean < 0 ? "text-red-300" : "text-white/30"}`}>{x.lean > 0 ? "↑" : x.lean < 0 ? "↓" : "·"}</span>
                <div className="flex-1">
                  <div className="text-white/85">{x.label}</div>
                  <div className="text-white/50">{x.value}</div>
                </div>
              </div>
            ))}
            {fs && <div className="text-[11px] text-violet-200/80 border-t border-white/5 pt-2">{fs.value}</div>}
          </div>
        );
      })()}

      {/* confluence strategies (NEW) — independent confirmation */}
      {trade && showResult && trade.readings.some(x => x.key.startsWith("c_") && x.key !== "c_score") && (() => {
        const cs = trade.readings.find(x => x.key === "c_score");
        const sc = cs ? parseInt(cs.value, 10) || 0 : 0;
        return (
          <div className="rounded-2xl border border-sky-400/30 bg-sky-500/[0.06] p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-bold">استراتيجيات التأكيد</span>
              <span className={`text-[12px] font-black px-2 py-0.5 rounded-lg ${Math.abs(sc) >= 2 ? "bg-sky-500 text-black" : "bg-white/10 text-white/70"}`}>
                {sc > 0 ? "+" : ""}{sc} / 4 {sc > 0 ? "↑" : sc < 0 ? "↓" : ""}
              </span>
            </div>
            {trade.readings.filter(x => ["c_bb", "c_div", "c_rej", "c_run"].includes(x.key)).map(x => (
              <div key={x.key} className="flex items-start gap-2 text-[12px]">
                <span className={`mt-0.5 w-5 text-center font-black ${x.lean > 0 ? "text-emerald-300" : x.lean < 0 ? "text-red-300" : "text-white/30"}`}>{x.lean > 0 ? "↑" : x.lean < 0 ? "↓" : "·"}</span>
                <div className="flex-1"><div className="text-white/85">{x.label}</div><div className="text-white/50">{x.value}</div></div>
              </div>
            ))}
            {cs && <div className="text-[11px] text-sky-200/80 border-t border-white/5 pt-2">{cs.value}</div>}
            {(() => { const tr = trade.readings.find(x => x.key === "tier"), rg = trade.readings.find(x => x.key === "regime"); return (tr || rg) ? (
              <div className="flex flex-wrap gap-2 text-[11px] pt-1">
                {tr && <span className="px-2 py-0.5 rounded-lg bg-black/30 text-sky-200/80">⚡ {tr.value}</span>}
                {rg && <span className="px-2 py-0.5 rounded-lg bg-black/30 text-white/60">📊 {rg.value}</span>}
              </div>
            ) : null; })()}
          </div>
        );
      })()}

      <button onClick={run} disabled={busy || !!closed}
        className="w-full h-14 rounded-2xl bg-orange-500 text-black text-lg font-black disabled:opacity-50 flex items-center justify-center gap-2 active:scale-[0.99]">
        {busy ? <><Loader2 className="w-5 h-5 animate-spin" />Claude يحلل…</> : trade ? <><RefreshCw className="w-5 h-5" />إشارة جديدة</> : <><Sparkles className="w-5 h-5" />حلّل الآن</>}
      </button>
      <p className="text-[11px] text-white/40 text-center leading-relaxed">
        الإشارة بالإجماع فقط (بلا أوزان): يجب أن تتفق كل الأصوات الاتجاهية المطلوبة، وأن تتوفر بيانات الفريمين المجاورين ويتفقا. الحياد أو نقص البيانات أو السوق المسطح يمنع الإشارة؛ القراءات المصنفة «معلوماتية» لا تُحسب صوتاً.
        الفريمات الصغيرة بحساسية أعلى. الإشارة دليل لا ضمان، ولا تضاعف.
      </p>
    </div>
  );
}

const VOTE_SHORT: Record<string, string> = { f_ribbon: "متوسطات", f_cross: "تقاطعات", f_rsi: "RSI×4", f_power: "قوة الدفع" };
const CONF_SHORT: Record<string, string> = { c_bb: "بولينجر", c_div: "دايفرجنس", c_rej: "ذيل رفض", c_run: "إرهاق" };

/** Opportunities now: the fusion engines over every live pair; tap one to analyse it. */
function ScanTab({ onPick, market, setMarket }: { onPick: (pair: string, frame: string) => void; market: Market; setMarket: (m: Market) => void }) {
  const [frame, setFrame] = useState("1m");
  const q = trpc.tradingAnalysis.signalBotScan.useQuery({ frame, market }, { refetchInterval: 15_000, retry: false });
  const d = q.data as any;
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  // buzz once when a pair turns strong
  const [seen, setSeen] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!d?.rows) return;
    const strong = d.rows.filter((r: any) => Math.abs(r.score) >= 2).map((r: any) => `${frame}:${r.pair}:${r.barTime}`);
    const fresh = strong.filter((k: string) => !seen.has(k));
    if (fresh.length && seen.size > 0) { try { navigator.vibrate?.(200); } catch { /* not supported */ } }
    if (fresh.length) setSeen(new Set([...seen, ...strong]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.at]);
  const strong = (d?.rows ?? []).filter((r: any) => Math.abs(r.score) >= 2);
  const weak = (d?.rows ?? []).filter((r: any) => Math.abs(r.score) === 1);
  const none = (d?.rows ?? []).filter((r: any) => r.score === 0);
  const Row = ({ r }: { r: any }) => {
    const up = r.direction === "HIGHER";
    return (
      <button onClick={() => onPick(r.pair, frame)}
        className={`w-full text-right rounded-2xl border p-3 flex items-center gap-3 active:scale-[0.99] ${Math.abs(r.score) >= 2 ? (up ? "border-emerald-400/50 bg-emerald-500/10" : "border-red-400/50 bg-red-500/10") : "border-white/10 bg-white/[0.03]"}`}>
        <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${r.direction ? (up ? "bg-emerald-500" : "bg-red-500") : "bg-white/10"}`}>
          {r.direction ? (up ? <TrendingUp className="w-5 h-5 text-black" /> : <TrendingDown className="w-5 h-5 text-black" />) : <Activity className="w-5 h-5 text-white/50" />}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-bold">{r.label}</span>
            {r.direction && <span className={`text-[12px] font-bold ${up ? "text-emerald-300" : "text-red-300"}`}>{up ? "صاعد" : "هابط"}</span>}
            <span className="mr-auto font-mono text-[12px] text-white/50">{r.price?.toFixed(r.decimals)}</span>
          </div>
          <div className="flex flex-wrap gap-1 mt-1">
            {r.votes.map((v: any) => (
              <span key={v.key} className={`text-[10px] px-1.5 py-0.5 rounded ${v.vote > 0 ? "bg-emerald-500/20 text-emerald-200" : v.vote < 0 ? "bg-red-500/20 text-red-200" : "bg-white/5 text-white/35"}`}>
                {VOTE_SHORT[v.key] ?? v.key} {v.vote > 0 ? "↑" : v.vote < 0 ? "↓" : "·"}
              </span>
            ))}
            {(r.confVotes ?? []).filter((v: any) => v.vote !== 0).map((v: any) => (
              <span key={v.key} className={`text-[10px] px-1.5 py-0.5 rounded border ${v.vote > 0 ? "border-emerald-400/40 text-emerald-200/90" : "border-red-400/40 text-red-200/90"}`}>
                {CONF_SHORT[v.key] ?? v.key} {v.vote > 0 ? "↑" : "↓"}
              </span>
            ))}
            {r.consensus && <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/25 text-emerald-100 font-bold">إجماع ✓</span>}
            {r.flat && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-200">هادئ</span>}
          </div>
        </div>
        <div className="flex flex-col items-center gap-0.5">
          <span className={`text-[13px] font-black px-2 py-1 rounded-lg ${Math.abs(r.score) >= 2 ? "bg-violet-500 text-black" : "bg-white/10 text-white/60"}`}>{r.score > 0 ? "+" : ""}{r.score}</span>
          {typeof r.conf === "number" && r.conf !== 0 && <span className={`text-[10px] ${Math.sign(r.conf) === Math.sign(r.score) ? "text-sky-300" : "text-amber-300"}`}>تأكيد {r.conf > 0 ? "+" : ""}{r.conf}</span>}
        </div>
      </button>
    );
  };
  return (
    <div className="space-y-3">
      <MarketToggle value={market} onChange={setMarket} />
      <div className="flex flex-wrap gap-1.5">
        {Object.keys(FRAME_LABEL).map(f => (
          <button key={f} onClick={() => setFrame(f)}
            className={`px-3 py-1.5 rounded-xl text-[13px] border ${frame === f ? "bg-orange-500 border-orange-400 text-black font-bold" : "border-white/10 text-white/70 bg-white/[0.03]"}`}>
            {FRAME_LABEL[f]}
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between text-[11px] text-white/45">
        <span className="inline-flex items-center gap-1"><Radio className="w-3 h-3 text-emerald-400" />مسح {d?.rows?.length ?? "…"} زوجاً ({market === "otc" ? "OTC" : market === "live" ? "حي" : "الكل"}) · يتحدّث كل 15 ث</span>
        <span>{d?.at ? `منذ ${Math.max(0, Math.round((now - d.at) / 1000))} ث` : ""}</span>
      </div>
      {market === "otc" && d && (d.rows?.length ?? 0) === 0 && <div className="rounded-2xl border border-fuchsia-400/30 bg-fuchsia-500/10 p-2.5 text-[12px] text-fuchsia-200">لا أزواج OTC الآن — افتح صفحة Quotex (الجسر) ليصل بثّ الأسعار.</div>}
      {market !== "otc" && d?.fxClosed && <div className="rounded-2xl border border-sky-400/30 bg-sky-500/10 p-2.5 text-[12px] text-sky-200">الفوركس مغلق — الماسح يعرض العملات الرقمية فقط (BTC وETH تتداول 24/7).</div>}
      {d?.warmingUp > 0 && <div className="rounded-2xl border border-violet-400/30 bg-violet-500/10 p-2.5 text-[12px] text-violet-200">يجمع الأسعار اللحظية لـ{d.warmingUp} زوجاً — محركات الاندماج تحتاج 60 شمعة: نحو {Math.round(({ "5s": 5, "15s": 15, "30s": 30 } as Record<string, number>)[frame] ?? 5)} دقيقة بعد إعادة تشغيل الخادم.</div>}
      {q.error && <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[13px] text-amber-200">{q.error.message}</div>}
      {q.isLoading && <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-white/50" /></div>}
      {d && (
        <>
          <div className="text-[12px] font-bold text-violet-300">اندماج قوي الآن (±2 فأكثر)</div>
          {strong.length ? strong.map((r: any) => <Row key={r.pair} r={r} />)
            : <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-4 text-center text-[13px] text-white/45">لا يوجد اندماج قوي على هذا الفريم الآن — انتظر أو جرّب فريماً آخر</div>}
          {weak.length > 0 && <div className="text-[12px] font-bold text-white/50 pt-1">اندماج ضعيف (±1)</div>}
          {weak.map((r: any) => <Row key={r.pair} r={r} />)}
          {none.length > 0 && (
            <details className="rounded-2xl border border-white/5 p-2">
              <summary className="text-[12px] text-white/40 cursor-pointer">بلا تلاقي ({none.length})</summary>
              <div className="space-y-2 mt-2">{none.map((r: any) => <Row key={r.pair} r={r} />)}</div>
            </details>
          )}
          <p className="text-[11px] text-white/40 leading-relaxed">
            تعرض «فرص الآن» الأزواج التي اتفقت فيها الأصوات الثمانية الاتجاهية كلها ولم يكن السوق مسطحاً. اضغط زوجاً لمراجعة التحليل اليدوي الذي يضيف EMA والاتجاه والمستويات ويفحص الفريمين المجاورين. «هادئ» = تقلّب منخفض.
          </p>
        </>
      )}
    </div>
  );
}

/** SUPER SIGNALS: >= 5 frames agree + >= 3/4 fusion engines on one of them — scanned every 20 s, journaled. */
function SuperTab({ onPick, market, setMarket }: { onPick: (pair: string, frame: string) => void; market: Market; setMarket: (m: Market) => void }) {
  const q = trpc.tradingAnalysis.signalBotSuper.useQuery({ market }, { refetchInterval: 5000 });
  const d = q.data as any;
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, []);
  const [seen, setSeen] = useState<Set<number>>(new Set());
  useEffect(() => {
    const ids: number[] = (d?.signals ?? []).map((x: any) => x.tradeId);
    const fresh = ids.filter(i => !seen.has(i));
    if (fresh.length && seen.size > 0) { try { navigator.vibrate?.([200, 100, 200]); } catch { /* no vibration */ } }
    if (fresh.length) setSeen(new Set([...seen, ...ids]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.signals?.length, d?.signals?.[0]?.tradeId]);
  const live = (d?.signals ?? []).filter((x: any) => !x.expired && x.expiryAt > now);
  const done = (d?.signals ?? []).filter((x: any) => x.expired || x.expiryAt <= now);
  const Card = ({ x }: { x: any }) => {
    const up = x.direction === "HIGHER"; const left = x.expiryAt - now;
    return (
      <div className={`rounded-2xl border p-3 space-y-2 ${up ? "border-emerald-400/50 bg-emerald-500/10" : "border-red-400/50 bg-red-500/10"}`}>
        <div className="flex items-center gap-2">
          <span className={`text-[11px] font-black px-2 py-0.5 rounded-lg ${up ? "bg-emerald-500 text-black" : "bg-red-500 text-black"}`}>SUPER</span>
          <span className="font-bold">{x.label}</span>
          <span className={`font-black ${up ? "text-emerald-300" : "text-red-300"}`}>{up ? "صاعد ↑" : "هابط ↓"}</span>
          <span className="mr-auto font-mono text-[12px] text-white/70">{left > 0 ? `${Math.ceil(left / 1000)}ث` : ""}</span>
        </div>
        <div className="text-[12px] text-white/70">دخول {x.entry?.toFixed(x.decimals)} · فريم الدخول <b>{FRAME_LABEL[x.entryFrame] ?? x.entryFrame}</b> · {x.agree}/{x.total} فريمات · اندماج أساسي {x.strongest}/4</div>
        <div className="flex flex-wrap gap-1">
          {x.frames.map((f: any) => (
            <span key={f.frame} className={`text-[10px] px-1.5 py-0.5 rounded ${f.score > 0 ? "bg-emerald-500/25 text-emerald-200" : f.score < 0 ? "bg-red-500/25 text-red-200" : "bg-white/5 text-white/35"}`}>
              {FRAME_LABEL[f.frame] ?? f.frame} {f.score > 0 ? "+" : ""}{f.score}
            </span>
          ))}
        </div>
        {x.confluence ? <div className="text-[11px] text-sky-200/85">تأكيد الاستراتيجيات: {x.confluence} ({x.confNet > 0 ? "+" : ""}{x.confNet}/4)</div>
          : <div className="text-[11px] text-white/40">بلا تأكيد إضافي ({x.confNet > 0 ? "+" : ""}{x.confNet}/4)</div>}
        {left <= 0 && <div className="text-[12px] text-white/50">انتهى الوقت المقترح — ادخل بتوقيتك</div>}
        {left > 0 && <button onClick={() => onPick(x.pair, x.entryFrame)} className="w-full h-9 rounded-xl bg-white/10 text-[13px] font-bold">حلّل بالذكاء الاصطناعي</button>}
      </div>
    );
  };
  return (
    <div className="space-y-3">
      <MarketToggle value={market} onChange={setMarket} />
      <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[12px] text-amber-100 leading-relaxed">
        <b>SUPER SIGNALS</b> — تظهر فقط عند توفر بيانات الفريمات <b>5ث، 15ث، 30ث، 1د، 2د، 3د، 5د، 15د</b> واتفاق <b>5/8</b> منها، مع اتفاق <b>3/4</b> محركات اندماج أساسية و<b>3/4</b> استراتيجيات تأكيد على فريم الدخول. السوق المسطح أو نقص بيانات أي فريم يمنع الإشارة. الدخول فوراً، والمدة شمعة واحدة من أقصر فريم قوي.
        <div className="mt-1 flex items-center gap-1 text-amber-200/90">{d?.telegram ? "✈️ المسح مستمر 24/7 والإشارات تصل إلى بوت تلغرام تلقائياً — حتى لو أغلقت هذه الصفحة." : "✈️ ربط تلغرام غير مفعّل (أضف TELEGRAM_BOT_TOKEN) — المسح يعمل فقط أثناء فتح هذا التبويب."}</div>
        <div className="text-amber-200/60 mt-1">يمسح {d?.state?.scannedPairs ?? "…"} زوجاً مفتوحاً كل 20 ثانية{d?.state?.lastRun ? ` · آخر مسح منذ ${Math.max(0, Math.round((now - d.state.lastRun) / 1000))} ث` : " · يبدأ الآن…"} · بلا حساب ربح/خسارة (تدخل بوقتك).</div>
      </div>
      {q.isLoading && <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin text-white/50" /></div>}
      {live.length > 0 && <div className="text-[12px] font-bold text-amber-300">إشارات حيّة الآن</div>}
      {live.map((x: any) => <Card key={x.tradeId} x={x} />)}
      {d && live.length === 0 && <div className="rounded-2xl border border-white/5 bg-white/[0.02] p-4 text-center text-[13px] text-white/45">لا إشارة SUPER الآن — الشرط صارم، وتظهر هنا تلقائياً مع اهتزاز حين تتحقق.</div>}
      {done.length > 0 && <div className="text-[12px] font-bold text-white/50 pt-1">آخر إشارات SUPER</div>}
      {done.slice(0, 15).map((x: any) => <Card key={x.tradeId} x={x} />)}
    </div>
  );
}

/** Signal log — the record of signals the bot gave (no win/loss: the user enters at their own time). */
function TodayTab() {
  const [scope, setScope] = useState<"today" | "all">("today");
  const q = trpc.tradingAnalysis.signalBotLog.useQuery({ scope }, { refetchInterval: 15000 });
  const s = q.data as any;
  const trades: Trade[] = s?.trades ?? [];
  const providerTag = (p: string) => (p === "super" ? "SUPER" : p === "claude+gemini" ? "Claude+Gemini" : p === "claude" ? "Claude" : p === "gemini" ? "Gemini" : "فني");
  const scoreOf = (t: Trade, key: string) => { const r = t.readings?.find(x => x.key === key); return r ? (parseInt(r.value, 10) || 0) : null; };
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        {(["today", "all"] as const).map(x => (
          <button key={x} onClick={() => setScope(x)}
            className={`flex-1 h-9 rounded-xl text-[13px] border ${scope === x ? "border-orange-400/70 text-orange-300 bg-orange-500/10" : "border-white/10 text-white/60"}`}>
            {x === "today" ? "اليوم (UTC)" : "كل السجل"}
          </button>
        ))}
      </div>
      <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3 text-[12px] text-white/60 leading-relaxed">
        سجل الإشارات التي أعطاها البوت — <b>بلا نسب ربح/خسارة</b>. أنت تدخل بوقتك الخاص (قد تدخل على فريم 3د بعد دقيقة أو دقيقتين)، فالإحصاء بزمن انتهاء ثابت لا يعبّر عن تداولك. استعمل الإشارة كدليل اتجاه ولحظة.
      </div>
      {!s ? <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-white/50" /></div> : (
        <div className="space-y-1.5">
          {trades.map((t: Trade) => {
            const fcore = scoreOf(t, "f_score"), ccore = scoreOf(t, "c_score");
            const up = t.direction === "HIGHER";
            return (
              <div key={t.id} className="flex items-center gap-2 rounded-xl border border-white/5 bg-white/[0.03] px-3 py-2 text-[12px]">
                {up ? <TrendingUp className="w-4 h-4 text-emerald-400 shrink-0" /> : <TrendingDown className="w-4 h-4 text-red-400 shrink-0" />}
                <span className="font-semibold">{t.pair}</span>
                <span className={`font-bold ${up ? "text-emerald-300" : "text-red-300"}`}>{up ? "صاعد" : "هابط"}</span>
                <span className="text-white/45">{FRAME_LABEL[t.frame] ?? t.frame}</span>
                {fcore != null && <span className="text-[10px] px-1 rounded bg-violet-500/20 text-violet-200">{fcore > 0 ? "+" : ""}{fcore}</span>}
                {ccore != null && ccore !== 0 && <span className="text-[10px] px-1 rounded bg-sky-500/20 text-sky-200">ت{ccore > 0 ? "+" : ""}{ccore}</span>}
                <span className="text-white/35 mr-auto text-[11px]">{providerTag(t.provider)}</span>
                <span className="text-white/40 font-mono text-[11px]">{new Date(t.entryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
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
  const [market, setMarket] = useState<Market>(() => { try { return (localStorage.getItem("hayo_bot_market") as Market) || "all"; } catch { return "all"; } });
  useEffect(() => { try { localStorage.setItem("hayo_bot_market", market); } catch { /* ignore */ } }, [market]);
  const title = useMemo(() => (tab === "signal" ? "الإشارة" : tab === "super" ? "SUPER SIGNALS" : tab === "scan" ? "فرص الآن" : "سجل الإشارات"), [tab]);
  const pick = (pair: string, frame: string) => { setPreset(p => ({ pair, frame, n: (p?.n ?? 0) + 1 })); setTab("signal"); };
  // Browser auto-translate (Chrome/Google Translate) rewrites text nodes behind React's back;
  // the next live update (countdown, result, readings) then crashes with
  // "NotFoundError: Failed to execute 'insertBefore' on 'Node'". The page is already Arabic,
  // so translation is switched off while the bot is open (restored on leave).
  useEffect(() => {
    const html = document.documentElement;
    const prevAttr = html.getAttribute("translate");
    const hadClass = html.classList.contains("notranslate");
    html.setAttribute("translate", "no"); html.classList.add("notranslate");
    const meta = document.createElement("meta"); meta.name = "google"; meta.content = "notranslate";
    document.head.appendChild(meta);
    return () => {
      if (prevAttr === null) html.removeAttribute("translate"); else html.setAttribute("translate", prevAttr);
      if (!hadClass) html.classList.remove("notranslate");
      meta.remove();
    };
  }, []);
  return (
    <div dir="rtl" translate="no" className="notranslate min-h-[100dvh] bg-[#0b0b0d] text-white flex flex-col">
      <header className="sticky top-0 z-10 bg-[#0b0b0d]/90 backdrop-blur border-b border-white/5">
        <div className="max-w-md mx-auto h-14 px-4 flex items-center gap-3">
          <Link href="/trading" className="text-white/70 flex items-center gap-1 text-[13px]"><ArrowRight className="w-4 h-4" />رجوع</Link>
          <div className="flex-1 text-center">
            <div className="font-bold text-[15px] leading-tight">بوت الإشارات</div>
            <div className="text-[10px] text-white/40">HAYO · Claude · أزواج حية</div>
          </div>
          <div className="w-12" />
        </div>
      </header>
      <main className="flex-1 w-full max-w-md mx-auto px-4 py-4 pb-24">
        <h1 className="text-2xl font-black mb-3">{title}</h1>
        {/* SignalTab stays mounted so a running countdown survives a tab switch */}
        <div className={tab === "signal" ? "" : "hidden"}><SignalTab preset={preset} /></div>
        {tab === "scan" && <ScanTab onPick={pick} market={market} setMarket={setMarket} />}
        {tab === "super" && <SuperTab onPick={pick} market={market} setMarket={setMarket} />}
        {tab === "today" && <TodayTab />}
      </main>
      <nav className="fixed bottom-0 inset-x-0 bg-[#0b0b0d]/95 backdrop-blur border-t border-white/5" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div className="max-w-md mx-auto grid grid-cols-4 h-16">
          {([["signal", "الإشارة", Zap], ["super", "SUPER", Sparkles], ["scan", "فرص الآن", Radio], ["today", "السجل", CalendarDays]] as const).map(([k, label, Icon]) => (
            <button key={k} onClick={() => setTab(k)} className={`flex flex-col items-center justify-center gap-1 text-[12px] ${tab === k ? "text-orange-400" : "text-white/50"}`}>
              <Icon className="w-5 h-5" />{label}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}
