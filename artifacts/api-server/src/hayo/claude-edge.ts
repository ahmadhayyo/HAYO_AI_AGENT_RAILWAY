/**
 * ════════════════════════════════════════════════════════════════════════
 *  CLAUDE EDGE — مختبر الأفضلية
 * ════════════════════════════════════════════════════════════════════════
 * Replays the platform's PROFESSIONAL analysis engine (pro-analysis.ts — the
 * very code behind the manual analysis and the auto-signals) bar by bar on real
 * history, with the three timeframes exactly as the live bot sees them (closed
 * bars only, no lookahead), executes every plan the way a trader would
 * (market / pending stop / pullback limit, spread, same-bar stop+target = stop,
 * timeout) and measures each CELL = pair × timeframe × grade, in R.
 *
 * Walk-forward: the first 60% of the period LEARNS which cells work, the last
 * 40% TESTS them on unseen data. A cell is:
 *   ✅ proven     — positive in both halves AND the test half's lower 95% bound
 *                   (corrected for the number of cells looked at) is above 0;
 *   🟡 promising  — positive in both halves, not yet significant;
 *   ⛔ losing     — negative in the test half (or in both);
 *   ⚪ thin       — too few trades to say anything.
 * The auto-signals can then be gated to non-losing cells, and every signal
 * carries its cell's measured record and a risk size from quarter-Kelly.
 *
 * No promise of profit is made anywhere: the lab says WHERE the engine has
 * earned money in the past and how sure we can be — nothing more.
 */
import { fetchHistory } from "./recent-backtest";
import { buildProReport, type ProReport } from "./pro-analysis";
import { fxSpread, rStats } from "./fx-sim";
import { loadBotSetting, saveBotSetting } from "./db";
import { atrSeries, type EvBar } from "./evidence";

const TF_MS: Record<string, number> = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "30m": 18e5, "1h": 36e5, "4h": 144e5, "1d": 864e5 };
/** adjacent frames (fetchHistory notation) */
const ADJ: Record<string, { higher: string; lower: string | null }> = {
  "5m": { higher: "15m", lower: "1m" }, "15m": { higher: "1h", lower: "5m" }, "30m": { higher: "1h", lower: "5m" },
  "1h": { higher: "4h", lower: "15m" }, "4h": { higher: "1d", lower: "1h" },
};
export const EDGE_TFS = ["15m", "1h", "4h", "5m"] as const;
const DEFAULT_DAYS: Record<string, number> = { "5m": 30, "15m": 90, "30m": 120, "1h": 270, "4h": 720 };
const STEP: Record<string, number> = { "5m": 2, "15m": 2, "30m": 1, "1h": 1, "4h": 1 };   // evaluate every k-th bar (CPU)
const WINDOW = 450, HI_WIN = 300, LO_WIN = 300;
const FILL_BARS = 12, MAX_HOLD = 48, BIN_N = 5;
const BINARY_PAYOUT = Number(process.env.HAYO_BINARY_PAYOUT ?? 0.83);
const MIN_N = 20;

export type CellStatus = "proven" | "promising" | "losing" | "thin";
/** exit rules compared per cell: the plan's TP2 (default), its TP1, or a symmetric 1.5 ATR stop/target at market */
export type ExitRule = "tp2" | "tp1" | "atr";
export const EXIT_LABEL: Record<ExitRule, string> = { tp2: "الهدف الثاني TP2", tp1: "الهدف الأول TP1", atr: "وقف وهدف 1.5 ATR" };
type Split = { train: number[]; test: number[] };
export interface EdgeCell {
  key: string; pair: string; tf: string; grade: string;
  fx: Record<ExitRule, Split>;                        // R per forex trade for each exit rule
  mirror: number[];                                   // same entries, OPPOSITE side, 1.5 ATR exits (is the direction better than its opposite?)
  hits: { h5: number[]; h10: number[]; h20: number[] }; // 1 = price moved the plan's way after N bars
  bin: Split;                                         // R per binary trade (+payout / −1)
}
export interface CellSummary {
  key: string; pair: string; tf: string; grade: string;
  n: number; nTest: number; meanTrain: number; meanTest: number; mean: number; wr: number; pf: number; loTestC: number;
  status: CellStatus; riskPct: number;
  /** exit rule chosen on the TRAINING half; the stats above are for it */
  exit: ExitRule;
  variants: Record<ExitRule, number>;                 // mean R of each rule (all trades)
  mirror: number; hit5: number; hit10: number; hit20: number;
  bin: { n: number; wr: number; mean: number; status: CellStatus };
}
export interface EdgeDiag { n: number; tp2: number; tp1: number; atr: number; mirror: number; hit5: number; hit10: number; hit20: number;
  /** the strict HIGH-ACCURACY subset (aligned strong-trend continuation): how it compares to all signals */
  hq: { n: number; atr: number; hit5: number; hit10: number; hit20: number; binN: number; binWr: number } }
export interface EdgeRun { tf: string; at: number; from: number; to: number; pairs: string[]; cells: CellSummary[]; tested: number; notes: string[]; diag?: EdgeDiag }

const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);
const mean = (a: number[]) => (a.length ? sum(a) / a.length : 0);

/** Forex outcome of a plan made on CLOSED bar i (R after spread), and the bar it ends on. null = never filled. */
function simPlan(b: EvBar[], i: number, pr: ProReport, spread: number, tpIdx = 1): { R: number; end: number } | null {
  const pl = pr.plan;
  if (!pl.side || pl.sl === null || !pl.tps.length) return null;
  const d = pl.side === "BUY" ? 1 : -1;
  const tp = (pl.tps[tpIdx] ?? pl.tps[0]).price;
  let entry: number, start: number;
  if (pl.entryType === "market" || pl.entryType === "range") {
    if (i + 1 >= b.length) return null;
    entry = b[i + 1].open; start = i + 1;
  } else {
    // pending stop beyond a level, or limit on a pullback: must be reached within FILL_BARS
    const e = pl.entryFrom!;
    const isLimit = pl.entryType === "pullback";
    let f = -1;
    for (let j = i + 1; j < Math.min(b.length, i + 1 + FILL_BARS); j++) {
      const touchedStopFirst = d === 1 ? b[j].low <= pl.sl : b[j].high >= pl.sl;
      const filled = isLimit ? (d === 1 ? b[j].low <= e : b[j].high >= e) : (d === 1 ? b[j].high >= e : b[j].low <= e);
      if (filled) { f = j; break; }
      if (touchedStopFirst) return null;                       // invalidated before the entry — cancelled
    }
    if (f < 0) return null;
    entry = e; start = f;
  }
  const risk = Math.abs(entry - pl.sl);
  if (!(risk > 0)) return null;
  const cost = spread / risk;                                  // the spread paid once, in R
  for (let j = start; j < Math.min(b.length, start + MAX_HOLD); j++) {
    const hitSL = d === 1 ? b[j].low <= pl.sl : b[j].high >= pl.sl;
    const hitTP = d === 1 ? b[j].high >= tp : b[j].low <= tp;
    if (hitSL) return { R: -1 - cost, end: j };                  // same bar → the stop (pessimistic)
    if (hitTP) return { R: Math.abs(tp - entry) / risk - cost, end: j };
  }
  const last = Math.min(b.length - 1, start + MAX_HOLD - 1);
  if (last <= start) return null;
  return { R: (d * (b[last].close - entry)) / risk - cost, end: last };
}

/** Symmetric exit at market: entry next open, stop and target k×ATR away, spread, timeout. */
function simAtr(b: EvBar[], i: number, d: 1 | -1, atr: number, spread: number, k = 1.5): number | null {
  if (!(atr > 0) || i + 1 >= b.length) return null;
  const entry = b[i + 1].open, risk = k * atr, sl = entry - d * risk, tp = entry + d * risk, cost = spread / risk;
  for (let j = i + 1; j < Math.min(b.length, i + 1 + MAX_HOLD); j++) {
    if (d === 1 ? b[j].low <= sl : b[j].high >= sl) return -1 - cost;
    if (d === 1 ? b[j].high >= tp : b[j].low <= tp) return 1 - cost;
  }
  const last = Math.min(b.length - 1, i + MAX_HOLD);
  return last > i + 1 ? (d * (b[last].close - entry)) / risk - cost : null;
}

/** Binary outcome of an immediate plan: next open → close BIN_N bars later. */
function simBinary(b: EvBar[], i: number, side: "BUY" | "SELL"): number | null {
  if (i + BIN_N >= b.length) return null;
  const e = b[i + 1].open, x = b[i + BIN_N].close;
  if (x === e) return null;
  return (side === "BUY" ? x > e : x < e) ? BINARY_PAYOUT : -1;
}

/** Bars of `src` CLOSED by time `closeT`, the last `n`. `ptr` is advanced monotonically. */
function closedUpTo(src: EvBar[], ms: number, closeT: number, ptr: { k: number }, n: number): EvBar[] {
  while (ptr.k + 1 < src.length && src[ptr.k + 1].t + ms <= closeT) ptr.k++;
  return ptr.k < 0 ? [] : src.slice(Math.max(0, ptr.k - n + 1), ptr.k + 1);
}

/**
 * Run the lab for one timeframe over a list of pairs. Long-running: yields to
 * the event loop between bars; `onProgress` and `shouldStop` like the other labs.
 */
export async function runClaudeEdge(opts: {
  tf: string; pairs: { code: string; symbol: string; decimals: number }[]; days?: number;
  onProgress?: (m: string) => void | Promise<void>; shouldStop?: () => boolean;
  /** test hooks */ fetcher?: Parameters<typeof fetchHistory>[4]; now?: number; pauseMs?: number; save?: boolean;
}): Promise<EdgeRun> {
  const { tf } = opts;
  const ms = TF_MS[tf], adj = ADJ[tf];
  if (!ms || !adj) throw new Error(`فريم غير مدعوم: ${tf} (المدعوم: ${EDGE_TFS.join(" ")})`);
  const days = opts.days ?? DEFAULT_DAYS[tf];
  const to = Math.floor((opts.now ?? Date.now()) / ms) * ms, from = to - days * 864e5;
  const cells = new Map<string, EdgeCell>();
  const notes: string[] = [];
  const pairsDone: string[] = [];
  let tFrom = Infinity, tTo = 0;
  const hq = { atr: [] as number[], h5: [] as number[], h10: [] as number[], h20: [] as number[], bin: [] as number[] };
  const yieldNow = () => new Promise<void>(r => setImmediate(r));
  for (const [pi, p] of opts.pairs.entries()) {
    if (opts.shouldStop?.()) { notes.push("أوقف مبكراً"); break; }
    await opts.onProgress?.(`⏳ ${p.code} (${pi + 1}/${opts.pairs.length}): تحميل التاريخ…`);
    const pause = opts.pauseMs ?? 250;
    const b = await fetchHistory(p.symbol, tf, from - WINDOW * ms, to, opts.fetcher, pause);
    if (b.length < WINDOW + 200) { notes.push(`${p.code}: تاريخ غير كافٍ (${b.length})`); continue; }
    const hMs = TF_MS[adj.higher], lMs = adj.lower ? TF_MS[adj.lower] : 0;
    const H = await fetchHistory(p.symbol, adj.higher, b[0].t - HI_WIN * hMs, to, opts.fetcher, pause);
    const L = adj.lower ? await fetchHistory(p.symbol, adj.lower, b[WINDOW].t - LO_WIN * lMs, to, opts.fetcher, pause) : [];
    const D = await fetchHistory(p.symbol, "1d", b[0].t - 40 * 864e5, to, opts.fetcher, pause);
    const spreadOf = (t: number) => fxSpread(p.code, t) ?? 0;
    const atrS = atrSeries(b);
    const hp = { k: -1 }, lp = { k: -1 }, dp = { k: -1 };
    let busyFx = -1, busyBin = -1, busyDiag = -1, lastYield = Date.now(), lastMsg = 0;
    const startI = WINDOW - 1, n = b.length;
    const cutI = startI + Math.floor((n - startI) * 0.6);
    for (let i = startI; i < n - 2; i += STEP[tf] ?? 1) {
      if (Date.now() - lastYield > 20) {
        await yieldNow(); lastYield = Date.now();
        if (opts.shouldStop?.()) break;
      }
      if (Date.now() - lastMsg > 5000) { lastMsg = Date.now(); await opts.onProgress?.(`⏳ ${p.code} (${pi + 1}/${opts.pairs.length}): ${Math.round(100 * (i - startI) / (n - startI))}%`); }
      if (i <= busyFx && i <= busyBin && i <= busyDiag) continue;
      const closeT = b[i].t + ms;
      const hi = closedUpTo(H, hMs, closeT, hp, HI_WIN);
      const lo = adj.lower ? closedUpTo(L, lMs, closeT, lp, LO_WIN) : [];
      const dd = closedUpTo(D, 864e5, closeT, dp, 40);
      let pr: ProReport;
      try {
        pr = buildProReport({
          pair: p.code, tf, decimals: p.decimals, bars: b.slice(i - WINDOW + 1, i + 1),
          higher: hi.length >= 60 ? { tf: adj.higher, bars: hi } : null,
          lower: lo.length >= 60 ? { tf: adj.lower!, bars: lo } : null,
          daily: dd.length ? dd : null, price: b[i].close, spread: spreadOf(closeT), now: closeT,
          market24x7: p.code === "BTCUSD" || p.code === "ETHUSD",
        });
      } catch { continue; }
      const pl = pr.plan;
      if (!pl.side || pl.grade === "—") continue;
      const key = `${p.code}|${tf}|${pl.grade}`;
      const cell: EdgeCell = cells.get(key) ?? { key, pair: p.code, tf, grade: pl.grade,
        fx: { tp2: { train: [], test: [] }, tp1: { train: [], test: [] }, atr: { train: [], test: [] } },
        mirror: [], hits: { h5: [], h10: [], h20: [] }, bin: { train: [], test: [] } };
      cells.set(key, cell);
      const half = i < cutI ? "train" : "test";
      if (pl.action !== "WAIT" && (i > busyFx || i > busyDiag)) {
        const sp = spreadOf(closeT), dd1: 1 | -1 = pl.side === "BUY" ? 1 : -1;
        // The plan as written (TP2 / TP1): a pending order counts only if it is filled.
        const r = i > busyFx ? simPlan(b, i, pr, sp, 1) : null;   // one open plan at a time
        if (r) {
          cell.fx.tp2[half].push(r.R); busyFx = r.end; tFrom = Math.min(tFrom, b[i].t); tTo = Math.max(tTo, b[i].t);
          const r1 = simPlan(b, i, pr, sp, 0); if (r1) cell.fx.tp1[half].push(r1.R);
        }
        // Measured for EVERY signal from its own bar — never only for filled orders (a stop
        // order fills only after price already moved the trade's way: that would flatter the
        // direction): the market 1.5 ATR exit, its mirror, and the direction hit rate.
        if (i > busyDiag) {
          busyDiag = i + BIN_N;
          const ra = simAtr(b, i, dd1, atrS[i], sp); if (ra !== null) cell.fx.atr[half].push(ra);
          const rm = simAtr(b, i, dd1 === 1 ? -1 : 1, atrS[i], sp); if (rm !== null) cell.mirror.push(rm);
          const hits: number[] = [];
          for (const [N, arr] of [[5, cell.hits.h5], [10, cell.hits.h10], [20, cell.hits.h20]] as const)
            if (i + N < n) { const mv = b[i + N].close - b[i + 1].open; if (mv) { const h = dd1 * mv > 0 ? 1 : 0; (arr as number[]).push(h); hits.push(h); } }
          if (pl.highAccuracy) {                                  // the strict high-accuracy subset, pooled over the run
            if (ra !== null) hq.atr.push(ra);
            if (i + 5 < n) { const mv = b[i + 5].close - b[i + 1].open; if (mv) hq.h5.push(dd1 * mv > 0 ? 1 : 0); }
            if (i + 10 < n) { const mv = b[i + 10].close - b[i + 1].open; if (mv) hq.h10.push(dd1 * mv > 0 ? 1 : 0); }
            if (i + 20 < n) { const mv = b[i + 20].close - b[i + 1].open; if (mv) hq.h20.push(dd1 * mv > 0 ? 1 : 0); }
            const rbq = simBinary(b, i, pl.side); if (rbq !== null) hq.bin.push(rbq);
          }
        }
      }
      const immediate = pl.entryType === "market" || pl.entryType === "range";
      const binBlocked = pl.blockers.some(x => !x.startsWith("السبريد"));
      if (immediate && !binBlocked && i > busyBin) {
        const r = simBinary(b, i, pl.side);
        if (r !== null) { cell.bin[half].push(r); busyBin = i + BIN_N; }
      }
    }
    pairsDone.push(p.code);
  }
  const tested = [...cells.values()].filter(c => c.fx.tp2.test.length >= MIN_N).length || 1;
  // multiple-testing correction across cells AND the 3 exit rules tried per cell
  const alpha = 0.05 / (tested * 3);
  const status = (tr: number[], te: number[], be = 0): CellStatus => {
    if (te.length < MIN_N || tr.length < 10) return "thin";
    const mTr = mean(tr) - be, mTe = mean(te) - be;
    if (mTe < 0) return "losing";
    if (mTr > 0 && rStats(te, alpha).lo - be > 0) return "proven";
    if (mTr > 0) return "promising";
    return "losing";
  };
  const summaries: CellSummary[] = [...cells.values()].map(c => {
    // choose the exit rule on the TRAINING half only, then judge it on the test half
    const rules: ExitRule[] = ["tp2", "tp1", "atr"];
    const exit = rules.filter(r => c.fx[r].train.length >= 10).sort((a, b) => mean(c.fx[b].train) - mean(c.fx[a].train))[0] ?? "tp2";
    const fx = c.fx[exit];
    const all = [...fx.train, ...fx.test], st = rStats(all);
    const te = rStats(fx.test, alpha);
    const s = status(fx.train, fx.test);
    // quarter-Kelly on R outcomes (mean / variance), only for proven / promising cells, 0.25–2 %
    const varR = st.sd ** 2;
    const kelly = varR > 0 ? st.mean / varR : 0;
    const riskPct = s === "proven" || s === "promising" ? Math.max(0.25, Math.min(2, Math.round(kelly * 25 * 4) / 4)) : 0;
    const binAll = [...c.bin.train, ...c.bin.test];
    const allOf = (r: ExitRule) => mean([...c.fx[r].train, ...c.fx[r].test]);
    return {
      key: c.key, pair: c.pair, tf: c.tf, grade: c.grade,
      n: all.length, nTest: fx.test.length, meanTrain: mean(fx.train), meanTest: mean(fx.test), mean: st.mean, wr: st.wr,
      pf: isFinite(st.pf) ? st.pf : 99, loTestC: te.lo, status: s, riskPct, exit,
      variants: { tp2: allOf("tp2"), tp1: allOf("tp1"), atr: allOf("atr") },
      mirror: mean(c.mirror), hit5: mean(c.hits.h5), hit10: mean(c.hits.h10), hit20: mean(c.hits.h20),
      bin: { n: binAll.length, wr: binAll.length ? binAll.filter(r => r > 0).length / binAll.length : 0, mean: mean(binAll), status: status(c.bin.train, c.bin.test) },
    };
  }).sort((a, b) => b.mean - a.mean);
  // pooled diagnosis over every cell: is the DIRECTION right, and which exit loses?
  const pool = (f: (c: EdgeCell) => number[]) => mean([...cells.values()].flatMap(f));
  const diag: EdgeDiag = {
    n: [...cells.values()].reduce((a, c) => a + c.fx.tp2.train.length + c.fx.tp2.test.length, 0),
    tp2: pool(c => [...c.fx.tp2.train, ...c.fx.tp2.test]), tp1: pool(c => [...c.fx.tp1.train, ...c.fx.tp1.test]),
    atr: pool(c => [...c.fx.atr.train, ...c.fx.atr.test]), mirror: pool(c => c.mirror),
    hit5: pool(c => c.hits.h5), hit10: pool(c => c.hits.h10), hit20: pool(c => c.hits.h20),
    hq: { n: hq.atr.length, atr: mean(hq.atr), hit5: mean(hq.h5), hit10: mean(hq.h10), hit20: mean(hq.h20),
      binN: hq.bin.length, binWr: hq.bin.length ? hq.bin.filter(r => r > 0).length / hq.bin.length : 0 },
  };
  const run: EdgeRun = { tf, at: Date.now(), from: tFrom, to: tTo, pairs: pairsDone, cells: summaries, tested, notes, diag };
  if (opts.save !== false) {
    await saveBotSetting(`claudeEdge:${tf}`, run);
    edgeCache.set(tf, run);
  }
  return run;
}

// ─── cache + gate used by the live signals ─────────────────────────────
const edgeCache = new Map<string, EdgeRun | null>();
let edgeLoadedAt = 0;
export async function refreshEdge(force = false): Promise<void> {
  if (!force && Date.now() - edgeLoadedAt < 10 * 60_000) return;
  for (const tf of EDGE_TFS) {
    try { edgeCache.set(tf, (await loadBotSetting<EdgeRun>(`claudeEdge:${tf}`)) ?? null); } catch { /* keep */ }
  }
  edgeLoadedAt = Date.now();
}
export function edgeRun(tf: string): EdgeRun | null { return edgeCache.get(tf) ?? null; }
export function edgeCell(pair: string, tf: string, grade: string): CellSummary | null {
  return edgeCache.get(tf)?.cells.find(c => c.pair === pair && c.grade === grade) ?? null;
}
/** Gate setting: "off" | "block-losing" (default) | "proven-only". */
export async function edgeGateMode(): Promise<"off" | "block-losing" | "proven-only"> {
  try { return ((await loadBotSetting<string>("claudeEdgeGate")) as any) ?? "block-losing"; } catch { return "block-losing"; }
}
export async function setEdgeGateMode(m: "off" | "block-losing" | "proven-only"): Promise<void> { await saveBotSetting("claudeEdgeGate", m); }

const ICON: Record<CellStatus, string> = { proven: "✅", promising: "🟡", losing: "⛔", thin: "⚪" };
const LABEL: Record<CellStatus, string> = { proven: "مثبتة", promising: "واعدة", losing: "خاسرة", thin: "عينة صغيرة" };
const r2 = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}R`;
/** One line for a signal: the cell's measured record (forex or binary). */
export function edgeLine(c: CellSummary | null, kind: "forex" | "binary"): string {
  if (!c) return "🧪 Claude Edge: هذه الخلية لم تُختبر بعد — شغّل /claude_edge";
  if (kind === "binary") return `🧪 Claude Edge (ثنائي): ${ICON[c.bin.status]} ${LABEL[c.bin.status]} — فوز ${(c.bin.wr * 100).toFixed(0)}% على ${c.bin.n} صفقة (التعادل ${(100 / (1 + BINARY_PAYOUT)).toFixed(1)}%)`;
  return `🧪 Claude Edge: ${ICON[c.status]} ${LABEL[c.status]} — ${r2(c.mean)}/صفقة، فوز ${(c.wr * 100).toFixed(0)}%، n=${c.n} | الخروج الأفضل: ${EXIT_LABEL[c.exit ?? "tp2"]}${c.riskPct ? ` | المخاطرة المقترحة ${c.riskPct}% من الرصيد` : ""}`;
}
/** Whether the gate lets a signal from this cell through. */
export function edgeAllows(c: CellSummary | null, mode: "off" | "block-losing" | "proven-only", kind: "forex" | "binary"): boolean {
  if (mode === "off") return true;
  if (!c) return mode !== "proven-only";                       // untested cell: only "proven-only" blocks it
  const s = kind === "binary" ? c.bin.status : c.status;
  return mode === "proven-only" ? s === "proven" : s !== "losing";
}

/** Telegram HTML report of one run. */
export function edgeReport(run: EdgeRun): string {
  const d = (t: number) => (isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 10) : "—");
  const by = (s: CellStatus) => run.cells.filter(c => c.status === s);
  const L: string[] = [
    `🧪 <b>Claude Edge — مختبر الأفضلية — ${run.tf}</b>`,
    `📅 ${d(run.from)} → ${d(run.to)} | ${run.pairs.length} زوج | تعلّم 60% ثم اختبار 40% على بيانات لم يرها`,
    `<i>نفس محرك التحليل الاحترافي، شمعة بشمعة، بالأطر الثلاثة، شامل السبريد والأوامر المعلّقة. النتيجة بالـR (1R = المخاطرة).</i>`,
    ``,
    `✅ مثبتة ${by("proven").length} | 🟡 واعدة ${by("promising").length} | ⛔ خاسرة ${by("losing").length} | ⚪ عينة صغيرة ${by("thin").length}`,
  ];
  if (run.diag) {
    const g = run.diag, pc = (v: number) => `${(v * 100).toFixed(1)}%`;
    L.push(``, `<b>🔬 التشخيص (كل الصفقات، n=${g.n}):</b>`,
      `• هل الاتجاه صحيح؟ السعر تحرك مع الإشارة بعد 5 شموع ${pc(g.hit5)} | 10 ${pc(g.hit10)} | 20 ${pc(g.hit20)} (العشوائي 50%)`,
      `• طريقة الخروج: الهدف الثاني ${r2(g.tp2)} | الهدف الأول ${r2(g.tp1)} | وقف=هدف 1.5 ATR ${r2(g.atr)}`,
      `• المرآة (نفس الصفقات بالاتجاه المعاكس، 1.5 ATR): ${r2(g.mirror)}`,
      g.hq.n >= 20
        ? `• 🎯 إشارات الدقة العالية فقط (اتجاه أعلى قوي + استمرار، n=${g.hq.n}): إصابة الاتجاه بعد 5 ${(g.hq.hit5 * 100).toFixed(1)}% | 10 ${(g.hq.hit10 * 100).toFixed(1)}% | 20 ${(g.hq.hit20 * 100).toFixed(1)}% | عائد 1.5 ATR ${r2(g.hq.atr)}${g.hq.binN >= 20 ? ` | ثنائي فوز ${(g.hq.binWr * 100).toFixed(1)}% على ${g.hq.binN}` : ""}`
        : `• 🎯 إشارات الدقة العالية: عددها ${g.hq.n} فقط — أقل من أن يُحكم عليها على هذا الفريم/الفترة`,
      // verdict on the direction from the hit rates: ±1.5 binomial standard errors around 50 %
      (() => { const se = 1.5 * 0.5 / Math.sqrt(Math.max(1, g.n)); const avg = (g.hit5 + g.hit10 + g.hit20) / 3;
        return avg > 0.5 + se ? (Math.max(g.tp2, g.tp1, g.atr) < 0 ? "✅ اتجاه الإشارات أفضل من العشوائي — الخسارة سببها إدارة الصفقة (الوقف/الهدف/السبريد)" : "✅ اتجاه الإشارات أفضل من العشوائي")
          : avg < 0.5 - se ? "⚠️ اتجاه الإشارات أسوأ من العشوائي — السوق ارتد أكثر مما استمر في هذه الفترة"
          : "⚪ اتجاه الإشارات لا يختلف عن العشوائي على هذا الفريم"; })());
  }
  const row = (c: CellSummary) => `${ICON[c.status]} <b>${c.pair} ${c.grade}</b> [${EXIT_LABEL[c.exit ?? "tp2"]}]: ${r2(c.mean)} | فوز ${(c.wr * 100).toFixed(0)}% | PF ${c.pf.toFixed(2)} | n=${c.n} (اختبار ${r2(c.meanTest)}، n=${c.nTest})${c.riskPct ? ` | مخاطرة ${c.riskPct}%` : ""}`;
  const good = run.cells.filter(c => c.status === "proven" || c.status === "promising");
  if (good.length) { L.push(``, `<b>أين يربح المحرك (فوركس):</b>`); for (const c of good.slice(0, 15)) L.push(row(c)); }
  const bad = run.cells.filter(c => c.status === "losing").sort((a, b) => a.mean - b.mean);
  if (bad.length) { L.push(``, `<b>أين يخسر (ستُحجب إشاراته):</b>`); for (const c of bad.slice(0, 10)) L.push(row(c)); }
  const binGood = run.cells.filter(c => c.bin.status === "proven" || c.bin.status === "promising");
  if (binGood.length) {
    L.push(``, `<b>الخيارات الثنائية (${BIN_N} شموع، التعادل ${(100 / (1 + BINARY_PAYOUT)).toFixed(1)}%):</b>`);
    for (const c of binGood.slice(0, 10)) L.push(`${ICON[c.bin.status]} ${c.pair} ${c.grade}: فوز ${(c.bin.wr * 100).toFixed(1)}% على ${c.bin.n}`);
  }
  if (!good.length && !binGood.length) L.push(``, `⚠️ لم تُثبت أي خلية ربحية على هذا الفريم في هذه الفترة. القرار الصادق: لا تتداول إشاراته الآلية على ${run.tf} بأموال حقيقية.`);
  if (run.notes.length) L.push(``, `<i>${run.notes.slice(0, 6).join("؛ ")}</i>`);
  L.push(``, `<i>"مثبتة" = موجبة في التعلّم والاختبار، والحد الأدنى للثقة 95% في الاختبار فوق الصفر بعد تصحيح ${run.tested} خلية × 3 طرق خروج (الطريقة تُختار من فترة التعلّم فقط). الأداء الماضي لا يضمن المستقبل — أعد المختبر شهرياً.</i>`);
  return L.join("\n");
}
