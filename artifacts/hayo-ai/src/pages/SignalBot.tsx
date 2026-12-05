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
  LineChart, Crosshair, Gauge, RefreshCw, Sparkles, CalendarDays, Radio, CheckCircle2, XCircle, MinusCircle,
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
  { key: "momentum", label: "الزخم" }, { key: "session", label: "الجلسة" }, { key: "ema", label: "EMA 50/200" },
  { key: "atLevel", label: "السعر عند مستوى" }, { key: "rsi", label: "RSI" },
];
const FRAME_LABEL: Record<string, string> = { "5s": "5 ث", "15s": "15 ث", "30s": "30 ث", "1m": "1 د", "2m": "2 د", "3m": "3 د", "5m": "5 د", "15m": "15 د" };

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

function SignalTab() {
  const meta = trpc.tradingAnalysis.signalBotMeta.useQuery(undefined, { refetchInterval: 60_000 });
  const [pair, setPair] = useState("EURUSD");
  const [frame, setFrame] = useState("1m");
  const [durationBy, setDurationBy] = useState<"frame" | "ai">("frame");
  const [now, setNow] = useState(Date.now());
  const [revealed, setRevealed] = useState(0);
  const analyze = trpc.tradingAnalysis.signalBotAnalyze.useMutation();
  const res = analyze.data as any;
  const trade: Trade | undefined = res?.trade;
  const expired = !!trade && now >= trade.expiryAt;
  const tradeQ = trpc.tradingAnalysis.signalBotTrade.useQuery(
    { id: trade?.id ?? 1 },
    { enabled: !!trade && expired, refetchInterval: (q: any) => ((q.state.data as any)?.status && (q.state.data as any).status !== "open" ? false : 1500) },
  );
  const settled: Trade | undefined = tradeQ.data && (tradeQ.data as any).status !== "open" ? (tradeQ.data as any) : undefined;

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!trade) { setRevealed(0); return; }
    setRevealed(0);
    let i = 0; const t = setInterval(() => { i++; setRevealed(i); if (i >= 8) clearInterval(t); }, 110);
    return () => clearInterval(t);
  }, [trade?.id]);

  const run = () => { analyze.reset(); analyze.mutate({ pair, frame, durationBy }); };
  const busy = analyze.isPending;
  const closed = meta.data && !meta.data.marketOpen;
  const up = trade?.direction === "HIGHER";
  const dec = res?.decimals ?? 5;
  const showResult = !!trade && revealed >= 8;

  return (
    <div className="space-y-3">
      {closed && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-[13px] text-amber-200">
          السوق مغلق الآن — الأزواج الحية تعمل من الأحد 21:00 إلى الجمعة 21:00 بتوقيت UTC.
        </div>
      )}

      {/* pair + frame */}
      <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3 space-y-3">
        <div className="flex items-center gap-2">
          <Radio className="w-4 h-4 text-emerald-400" />
          <select value={pair} onChange={e => setPair(e.target.value)} disabled={busy}
            className="flex-1 bg-transparent text-lg font-bold outline-none [&>option]:bg-zinc-900">
            {(meta.data?.pairs ?? [{ id: "EURUSD", label: "EUR/USD" }]).map((p: any) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300">سوق حي</span>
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
            className={`relative overflow-hidden rounded-3xl border p-5 ${up ? "border-emerald-400/40 bg-gradient-to-br from-emerald-500/25 to-transparent" : "border-red-400/40 bg-gradient-to-br from-red-500/25 to-transparent"}`}>
            <Spark data={res?.spark ?? []} up={up} />
            <div className="relative flex items-center gap-4">
              <div className={`w-16 h-16 rounded-full flex items-center justify-center ${up ? "bg-emerald-500" : "bg-red-500"}`}>
                {up ? <TrendingUp className="w-8 h-8 text-black" /> : <TrendingDown className="w-8 h-8 text-black" />}
              </div>
              <div className="flex-1">
                <div className={`text-3xl font-black ${up ? "text-emerald-300" : "text-red-300"}`}>{up ? "صاعد" : "هابط"} <span className="text-lg opacity-70">{up ? "HIGHER" : "LOWER"}</span></div>
                <div className="text-[12px] text-white/70">ادخل فوراً · مدة {fmtDur(trade.durationSec)}{trade.durationBy === "ai" ? " (حددها AI)" : ""}</div>
              </div>
            </div>
            <div className="relative mt-4 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-black/25 p-2"><div className="text-[10px] text-white/50">الدخول</div><div className="font-mono text-sm">{trade.entry.toFixed(dec)}</div></div>
              <div className="rounded-xl bg-black/25 p-2"><div className="text-[10px] text-white/50">{expired ? "انتهت" : "المتبقي"}</div><div className="font-mono text-sm">{mmss(trade.expiryAt - now)}</div></div>
              <div className="rounded-xl bg-black/25 p-2"><div className="text-[10px] text-white/50">ثقة النموذج</div><div className="font-mono text-sm">{trade.confidence}%</div></div>
            </div>
            {expired && (
              <div className="relative mt-3 rounded-xl bg-black/30 p-2.5 text-center text-[14px] font-bold">
                {!settled ? <span className="inline-flex items-center gap-2 text-white/70"><Loader2 className="w-4 h-4 animate-spin" />حساب النتيجة بالسعر الحي…</span>
                  : settled.status === "win" ? <span className="text-emerald-300 inline-flex items-center gap-1.5"><CheckCircle2 className="w-5 h-5" />ربح — الإغلاق {settled.exitPrice?.toFixed(dec)}</span>
                  : settled.status === "loss" ? <span className="text-red-300 inline-flex items-center gap-1.5"><XCircle className="w-5 h-5" />خسارة — الإغلاق {settled.exitPrice?.toFixed(dec)}</span>
                  : settled.status === "tie" ? <span className="text-white/80 inline-flex items-center gap-1.5"><MinusCircle className="w-5 h-5" />تعادل — الإغلاق {settled.exitPrice?.toFixed(dec)}</span>
                  : <span className="text-amber-200">تعذّر حساب النتيجة (انقطاع البث)</span>}
                {settled?.approx && <div className="text-[10px] font-normal text-white/50">سعر تقريبي — فات الخادمَ لحظةُ الانتهاء الدقيقة</div>}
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

      <button onClick={run} disabled={busy || !!closed}
        className="w-full h-14 rounded-2xl bg-orange-500 text-black text-lg font-black disabled:opacity-50 flex items-center justify-center gap-2 active:scale-[0.99]">
        {busy ? <><Loader2 className="w-5 h-5 animate-spin" />Claude يحلل…</> : trade ? <><RefreshCw className="w-5 h-5" />إشارة جديدة</> : <><Sparkles className="w-5 h-5" />حلّل الآن</>}
      </button>
      <p className="text-[11px] text-white/40 text-center leading-relaxed">
        نقطة التعادل عند عائد {Math.round((1 / (meta.data?.breakevenWr ?? 0.5405) - 1) * 100)}٪ هي {((meta.data?.breakevenWr ?? 0.5405) * 100).toFixed(2)}٪ فوز.
        كل إشارة تُسجَّل وتُحسب نتيجتها بالسعر الحي — راجع تبويب "اليوم" قبل المخاطرة. لا تضاعف قبل أن يُثبت السجل شيئاً.
      </p>
    </div>
  );
}

function TodayTab() {
  const [scope, setScope] = useState<"today" | "all">("today");
  const q = trpc.tradingAnalysis.signalBotStats.useQuery({ scope }, { refetchInterval: 5000 });
  const s = q.data as any;
  const be = s?.breakevenWr ?? 0.5405;
  const wrColor = s?.winRate == null ? "text-white" : s.winRate >= be ? "text-emerald-300" : "text-red-300";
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
      {!s ? <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-white/50" /></div> : (
        <>
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3">
              <div className="text-[11px] text-white/50">نسبة الفوز</div>
              <div className={`text-2xl font-black ${wrColor}`}>{s.winRate == null ? "—" : `${(s.winRate * 100).toFixed(1)}%`}</div>
              <div className="text-[10px] text-white/40">التعادل {(be * 100).toFixed(2)}% · التعادل مسترد</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3">
              <div className="text-[11px] text-white/50">أطول سلسلة خسائر</div>
              <div className="text-2xl font-black text-amber-200">{s.maxLossStreak}</div>
              <div className="text-[10px] text-white/40">الحالية: {s.currentLossStreak}</div>
            </div>
          </div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3 grid grid-cols-5 text-center text-[12px]">
            <div><div className="text-white/50">صفقات</div><div className="font-bold">{s.trades}</div></div>
            <div><div className="text-white/50">ربح</div><div className="font-bold text-emerald-300">{s.wins}</div></div>
            <div><div className="text-white/50">خسارة</div><div className="font-bold text-red-300">{s.losses}</div></div>
            <div><div className="text-white/50">تعادل</div><div className="font-bold">{s.ties}</div></div>
            <div><div className="text-white/50">مفتوحة</div><div className="font-bold">{s.open}</div></div>
          </div>
          {s.trades > 0 && s.trades < 100 && (
            <p className="text-[11px] text-amber-200/80 leading-relaxed">العيّنة صغيرة ({s.trades} صفقة): أي نسبة دون ~100 إشارة مسجّلة لا تكفي للحكم على البوت.</p>
          )}
          {(s.byStrength ?? []).some((x: any) => x.trades > 0) && (
            <div className="rounded-2xl border border-violet-400/20 bg-violet-500/[0.05] p-3">
              <div className="text-[12px] text-white/60 mb-2">حسب قوة الاندماج — هل الإشارات القوية أدق فعلاً؟</div>
              <div className="grid grid-cols-3 gap-2 text-center">
                {s.byStrength.map((x: any) => (
                  <div key={x.label} className="rounded-lg bg-black/30 p-2">
                    <div className="text-[10px] text-white/50">{x.label}</div>
                    <div className={`font-bold ${x.winRate == null ? "" : x.winRate >= be ? "text-emerald-300" : "text-red-300"}`}>{x.winRate == null ? "—" : `${(x.winRate * 100).toFixed(1)}%`}</div>
                    <div className="text-[10px] text-white/40">{x.trades} صفقة</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {s.byFrame.length > 0 && (
            <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3">
              <div className="text-[12px] text-white/60 mb-2">حسب الفريم</div>
              <div className="flex flex-wrap gap-2">
                {s.byFrame.map((f: any) => (
                  <span key={f.frame} className="text-[12px] px-2 py-1 rounded-lg bg-black/30">
                    {FRAME_LABEL[f.frame] ?? f.frame}: {f.winRate == null ? "—" : `${(f.winRate * 100).toFixed(0)}%`} ({f.trades})
                  </span>
                ))}
              </div>
            </div>
          )}
          <div className="space-y-1.5">
            {s.recent.map((t: Trade) => (
              <div key={t.id} className="flex items-center gap-2 rounded-xl border border-white/5 bg-white/[0.03] px-3 py-2 text-[12px]">
                {t.direction === "HIGHER" ? <TrendingUp className="w-4 h-4 text-emerald-400" /> : <TrendingDown className="w-4 h-4 text-red-400" />}
                <span className="font-semibold">{t.pair}</span>
                <span className="text-white/50">{FRAME_LABEL[t.frame] ?? t.frame} · {fmtDur(t.durationSec)}</span>
                <span className="text-white/40 mr-auto">{new Date(t.entryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                <span className={`font-bold ${t.status === "win" ? "text-emerald-300" : t.status === "loss" ? "text-red-300" : "text-white/60"}`}>
                  {t.status === "win" ? "ربح" : t.status === "loss" ? "خسارة" : t.status === "tie" ? "تعادل" : t.status === "open" ? "جارية" : "ملغاة"}
                </span>
              </div>
            ))}
            {s.recent.length === 0 && <div className="text-center text-[13px] text-white/40 py-6">لا صفقات بعد</div>}
          </div>
        </>
      )}
    </div>
  );
}

export default function SignalBot() {
  const [tab, setTab] = useState<"signal" | "today">("signal");
  const title = useMemo(() => (tab === "signal" ? "الإشارة" : "سجل النتائج"), [tab]);
  return (
    <div dir="rtl" className="min-h-[100dvh] bg-[#0b0b0d] text-white flex flex-col">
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
        {tab === "signal" ? <SignalTab /> : <TodayTab />}
      </main>
      <nav className="fixed bottom-0 inset-x-0 bg-[#0b0b0d]/95 backdrop-blur border-t border-white/5" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div className="max-w-md mx-auto grid grid-cols-2 h-16">
          {([["signal", "الإشارة", Zap], ["today", "اليوم", CalendarDays]] as const).map(([k, label, Icon]) => (
            <button key={k} onClick={() => setTab(k)} className={`flex flex-col items-center justify-center gap-1 text-[12px] ${tab === k ? "text-orange-400" : "text-white/50"}`}>
              <Icon className="w-5 h-5" />{label}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}
