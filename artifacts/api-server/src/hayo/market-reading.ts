/**
 * Market reading (قراءة السوق) — DESCRIPTIVE context for the technical-analysis
 * sections (web "with AI" / "without AI" and the Telegram bot). It never emits a
 * BUY/SELL signal.
 *
 *  1) Multi-timeframe S/R levels — a port of the user's MTF_Confluence_SR.mq4
 *     with its DEFAULT inputs: ATR zig-zag wick-tip pivots per timeframe on CLOSED
 *     bars (higher timeframes aggregated from the base candles), recency-weighted,
 *     greedy clustering, and a dwell-time z-score (is the level touched more than
 *     a random walk would touch that price?). Tier A = z>=3, B = z>=1.5.
 *  2) Extreme-value panel — RSI(2), RSI(3), Stochastic(5,3), Bollinger(20,3),
 *     CCI(14)±200, Williams%R(10), distance from EMA50 in ATR, 5 same-colour candles.
 *
 * Measured (2026-12, Yahoo H1 2.8y + M5 59d, 23 pairs, spread charged): neither the
 * levels nor the extremes nor their confluence gave a forex edge in R — even before
 * spread they were ≈0R. That is why this module is a reading, not a signal.
 */

export interface RCandle { time: number | string; open: number; high: number; low: number; close: number }

export interface SRLevel {
  tf: string; price: number; side: "support" | "resistance";
  tier: "A" | "B"; z: number; touches: number; distAtr: number;
}
export interface ExtremeItem { id: string; label: string; value: string; state: "oversold" | "overbought" | null }
export interface MarketReading {
  tfs: [string, string, string];
  levels: SRLevel[];
  nearestSupport: SRLevel | null;
  nearestResistance: SRLevel | null;
  atLevel: SRLevel | null;
  trendByTf: Array<{ tf: string; trend: "UP" | "DOWN" | "RANGE" | "?" }>;
  extremes: ExtremeItem[];
  extremeBias: "oversold" | "overbought" | "mixed" | "none";
  summary: string[];
  evidenceNote: string;
}

// ── indicator defaults (MTF_Confluence_SR.mq4), in BASE-bar units ─────────────
const NBARS = [900, 450, 300];
const MINBARS = [60, 12, 8];
const SWING_K = [1.5, 1.2, 1.0];
const HALF_LIFE = 600;   // base bars
const MAX_IDLE = 720;    // base bars
const TOL_ATR = 0.30, CLUSTER_HW = 1.0, MIN_TOUCH = 2, TIER_A = 3.0, TIER_B = 1.5, MAX_PER_SIDE = 2, MAX_DIST_ATR = 4.0;

export const EVIDENCE_NOTE =
  "قراءة وصفية وليست إشارة: قيس دمج القيم المتطرفة مع مستويات الدعم/المقاومة على 23 زوجاً (H1 لسنتين ونصف + M5) — " +
  "لا أفضلية في الفوركس (≈0R قبل السبريد، و‑0.15R على H1 بعده). استخدمها لتحديد أماكن الوقف والهدف وفهم السياق فقط.";

/** Ladder of three timeframes for a base timeframe (seconds). */
export function readingLadder(baseSec: number): Array<{ sec: number; name: string }> {
  const L: Record<number, Array<[number, string]>> = {
    // Seconds charts need a seconds-scale ladder. Falling back to 1h here left the
    // S/R module with almost no aggregated bars and silently produced no levels.
    5: [[5, "5s"], [15, "15s"], [30, "30s"]],
    10: [[10, "10s"], [30, "30s"], [60, "1m"]],
    15: [[15, "15s"], [60, "1m"], [180, "3m"]],
    30: [[30, "30s"], [120, "2m"], [300, "5m"]],
    60: [[60, "1m"], [300, "5m"], [900, "15m"]],
    300: [[300, "5m"], [900, "15m"], [3600, "1h"]],
    900: [[900, "15m"], [3600, "1h"], [14400, "4h"]],
    1800: [[1800, "30m"], [7200, "2h"], [28800, "8h"]],
    3600: [[3600, "1h"], [14400, "4h"], [86400, "1d"]],
    14400: [[14400, "4h"], [86400, "1d"], [604800, "1w"]],
    86400: [[86400, "1d"], [604800, "1w"], [2419200, "4w"]],
  };
  return (L[baseSec] ?? L[3600]).map(([sec, name]) => ({ sec, name }));
}

export function intervalSeconds(interval: string): number {
  const m: Record<string, number> = { "1min": 60, "1m": 60, "5min": 300, "5m": 300, "15min": 900, "15m": 900, "30min": 1800, "30m": 1800, "1h": 3600, "4h": 14400, "1day": 86400, "1d": 86400 };
  return m[interval] ?? 3600;
}

function toSec(t: number | string): number {
  if (typeof t === "number") return t > 1e12 ? Math.floor(t / 1000) : t;
  const s = /[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(" ", "T") + "Z";
  return Math.floor(Date.parse(s) / 1000);
}

interface Bars { t: number[]; o: number[]; h: number[]; l: number[]; c: number[] }

/** Closed bars of a coarser timeframe aggregated from base candles (oldest → newest). */
function aggregate(b: Bars, sec: number, baseSec: number, lastOpen: number): Bars {
  if (sec === baseSec) return b;
  const out: Bars = { t: [], o: [], h: [], l: [], c: [] };
  // the bucket still forming at the time of the next base bar is excluded
  const cur = Math.floor((lastOpen + baseSec) / sec);
  for (let i = 0; i < b.t.length; i++) {
    const k = Math.floor(b.t[i] / sec);
    if (k >= cur) break;
    const n = out.t.length;
    if (n && Math.floor(out.t[n - 1] / sec) === k) {
      out.h[n - 1] = Math.max(out.h[n - 1], b.h[i]); out.l[n - 1] = Math.min(out.l[n - 1], b.l[i]); out.c[n - 1] = b.c[i];
    } else { out.t.push(k * sec); out.o.push(b.o[i]); out.h.push(b.h[i]); out.l.push(b.l[i]); out.c.push(b.c[i]); }
  }
  return out;
}

function tail(b: Bars, n: number): Bars {
  const s = Math.max(0, b.t.length - n);
  return { t: b.t.slice(s), o: b.o.slice(s), h: b.h.slice(s), l: b.l.slice(s), c: b.c.slice(s) };
}

/** Mean true range of the 14 newest closed bars (the indicator's AtrArr). */
function atr14(b: Bars): number {
  const n = b.c.length;
  if (n < 16) return 0;
  let s = 0;
  for (let i = n - 14; i < n; i++) s += Math.max(b.h[i] - b.l[i], Math.abs(b.h[i] - b.c[i - 1]), Math.abs(b.l[i] - b.c[i - 1]));
  return s / 14;
}

interface Pivot { p: number; t: number; w: number; high: boolean }

function pivots(b: Bars, thr: number, now: number, baseSec: number): Pivot[] {
  const P: Pivot[] = [];
  const n = b.c.length;
  if (n < 12 || thr <= 0) return P;
  const add = (i: number, high: boolean) => {
    const rg = b.h[i] - b.l[i];
    const wick = high ? b.h[i] - Math.max(b.o[i], b.c[i]) : Math.min(b.o[i], b.c[i]) - b.l[i];
    const wf = rg > 0 ? wick / rg : 0;
    const age = Math.max(0, (now - b.t[i]) / baseSec);
    P.push({ p: high ? b.h[i] : b.l[i], t: b.t[i], w: Math.pow(0.5, age / HALF_LIFE) * (0.6 + 0.4 * wf), high });
  };
  let dir = 0, hi = b.h[0], lo = b.l[0], hiI = 0, loI = 0;
  for (let s = 1; s < n; s++) {
    const h = b.h[s], l = b.l[s];
    if (dir === 0) {
      if (h > hi) { hi = h; hiI = s; }
      if (l < lo) { lo = l; loI = s; }
      if (hi - lo >= thr) {
        if (hiI < loI) { add(hiI, true); dir = -1; }
        else if (loI < hiI) { add(loI, false); dir = 1; }
      }
    } else if (dir > 0) {
      if (h > hi) { hi = h; hiI = s; }
      else if (hi - l >= thr) { add(hiI, true); dir = -1; lo = l; loI = s; }
    } else {
      if (l < lo) { lo = l; loI = s; }
      else if (h - lo >= thr) { add(loI, false); dir = 1; hi = h; hiI = s; }
    }
  }
  return P;
}

function trendOf(P: Pivot[]): "UP" | "DOWN" | "RANGE" | "?" {
  const hs = P.filter(p => p.high).slice(-2), ls = P.filter(p => !p.high).slice(-2);
  if (hs.length < 2 || ls.length < 2) return "?";
  if (hs[1].p > hs[0].p && ls[1].p > ls[0].p) return "UP";
  if (hs[1].p < hs[0].p && ls[1].p < ls[0].p) return "DOWN";
  return "RANGE";
}

function levelsForTf(b: Bars, P: Pivot[], atr: number, px: number, now: number, baseSec: number, atrTop: number, tf: string):
  Array<SRLevel & { rank: number }> {
  if (P.length < 2 || atr <= 0) return [];
  const tol = TOL_ATR * atr, hw = tol * CLUSTER_HW;
  const Nw = P.reduce((a, p) => a + p.w, 0);
  let area = 0; for (let i = 0; i < b.c.length; i++) area += b.h[i] - b.l[i];
  if (Nw <= 0 || area <= 0) return [];
  const used = new Array(P.length).fill(false);
  const out: Array<SRLevel & { rank: number }> = [];
  for (let it = 0; it < 60; it++) {
    let bi = -1, bw = 0;
    for (let a = 0; a < P.length; a++) {
      if (used[a]) continue;
      let w = 0;
      for (let c = 0; c < P.length; c++) if (!used[c] && Math.abs(P[c].p - P[a].p) <= hw) w += P[c].w;
      if (w > bw) { bw = w; bi = a; }
    }
    if (bi < 0) break;
    let sw = 0, sp = 0;
    for (let c = 0; c < P.length; c++) if (!used[c] && Math.abs(P[c].p - P[bi].p) <= hw) { sw += P[c].w; sp += P[c].w * P[c].p; }
    if (sw <= 0) { used[bi] = true; continue; }
    const cen = sp / sw;
    let cnt = 0, ws = 0, tL = 0;
    for (let m = 0; m < P.length; m++) {
      if (used[m] || Math.abs(P[m].p - cen) > hw) continue;
      used[m] = true; cnt++; ws += P[m].w; if (P[m].t > tL) tL = P[m].t;
    }
    if (cnt === 0) { used[bi] = true; continue; }
    if (cnt < MIN_TOUCH) continue;
    if ((now - tL) / baseSec > MAX_IDLE) continue;
    let cover = 0;
    for (let j = 0; j < 9; j++) {
      const x = cen - hw + (2 * hw * j) / 8;
      for (let s = 0; s < b.c.length; s++) if (b.l[s] <= x && b.h[s] >= x) cover++;
    }
    cover /= 9;
    const e = (Nw * cover * 2 * hw) / area;
    const z = Math.max(0, Math.min(6, (ws - e) / Math.sqrt(e + 0.5)));
    if (z < TIER_B) continue;
    if (Math.abs(cen - px) > MAX_DIST_ATR * atrTop) continue;
    const tier = z >= TIER_A ? "A" : "B";
    out.push({ tf, price: cen, side: cen > px ? "resistance" : "support", tier, z: Math.round(z * 10) / 10, touches: cnt,
      distAtr: Math.round((Math.abs(cen - px) / atrTop) * 100) / 100, rank: (tier === "A" ? 300 : 200) + z });
  }
  const pick = (side: SRLevel["side"]) => out.filter(x => x.side === side).sort((a, b2) => b2.rank - a.rank).slice(0, MAX_PER_SIDE);
  return [...pick("support"), ...pick("resistance")];
}

// ── extremes ────────────────────────────────────────────────────────────────
function rsiLast(c: number[], n: number): number {
  let au = 0, ad = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    au = (au * (n - 1) + Math.max(d, 0)) / n; ad = (ad * (n - 1) + Math.max(-d, 0)) / n;
  }
  return ad === 0 ? 100 : 100 - 100 / (1 + au / ad);
}

function extremes(b: Bars): ExtremeItem[] {
  const { o, h, l, c } = b; const n = c.length; const out: ExtremeItem[] = [];
  if (n < 60) return out;
  const st = (lo: boolean, hi: boolean): ExtremeItem["state"] => lo ? "oversold" : hi ? "overbought" : null;
  const r2 = rsiLast(c, 2), r3 = rsiLast(c, 3);
  out.push({ id: "rsi2", label: "RSI(2) 5/95", value: r2.toFixed(1), state: st(r2 < 5, r2 > 95) });
  out.push({ id: "rsi3", label: "RSI(3) 10/90", value: r3.toFixed(1), state: st(r3 < 10, r3 > 90) });
  const rawK = (i: number) => { const hh = Math.max(...h.slice(i - 4, i + 1)), ll = Math.min(...l.slice(i - 4, i + 1)); return hh === ll ? 50 : (100 * (c[i] - ll)) / (hh - ll); };
  const k = (rawK(n - 1) + rawK(n - 2) + rawK(n - 3)) / 3;
  out.push({ id: "stoch5", label: "Stochastic(5,3) 5/95", value: k.toFixed(1), state: st(k < 5, k > 95) });
  const w20 = c.slice(-20); const m = w20.reduce((a, x) => a + x, 0) / 20;
  const sd = Math.sqrt(w20.reduce((a, x) => a + (x - m) ** 2, 0) / 20);
  const zb = sd > 0 ? (c[n - 1] - m) / sd : 0;
  out.push({ id: "bb3", label: "Bollinger(20, 3σ)", value: `${zb.toFixed(2)}σ`, state: st(zb < -3, zb > 3) });
  const tp = c.map((x, i) => (h[i] + l[i] + x) / 3); const t14 = tp.slice(-14); const mt = t14.reduce((a, x) => a + x, 0) / 14;
  const md = t14.reduce((a, x) => a + Math.abs(x - mt), 0) / 14; const cci = md > 0 ? (tp[n - 1] - mt) / (0.015 * md) : 0;
  out.push({ id: "cci14", label: "CCI(14) ±200", value: cci.toFixed(0), state: st(cci < -200, cci > 200) });
  const h10 = Math.max(...h.slice(-10)), l10 = Math.min(...l.slice(-10)); const wpr = h10 === l10 ? -50 : (-100 * (h10 - c[n - 1])) / (h10 - l10);
  out.push({ id: "wpr10", label: "Williams %R(10) -97/-3", value: wpr.toFixed(1), state: st(wpr < -97, wpr > -3) });
  let e = c[0]; const kk = 2 / 51; for (let i = 1; i < n; i++) e = c[i] * kk + e * (1 - kk);
  const a14 = atr14(b); const dE = a14 > 0 ? (c[n - 1] - e) / a14 : 0;
  out.push({ id: "ema50dist", label: "البعد عن EMA50 (ATR)", value: dE.toFixed(2), state: st(dE < -3, dE > 3) });
  let run = 1; const col = (i: number) => Math.sign(c[i] - o[i]);
  for (let i = n - 1; i > 0 && col(i) !== 0 && col(i) === col(i - 1); i--) run++;
  const lastCol = col(n - 1);
  out.push({ id: "samecolor", label: "شموع متتالية بنفس اللون", value: `${lastCol === 0 ? 0 : run} ${lastCol > 0 ? "صاعدة" : lastCol < 0 ? "هابطة" : ""}`.trim(),
    state: st(run >= 5 && lastCol < 0, run >= 5 && lastCol > 0) });
  return out;
}

/** Build the reading from CLOSED base candles (oldest → newest). Returns null when too short. */
export function computeMarketReading(candles: RCandle[], baseSec: number, decimals = 5): MarketReading | null {
  if (!Array.isArray(candles) || candles.length < 80) return null;
  const base: Bars = { t: [], o: [], h: [], l: [], c: [] };
  for (const k of candles) {
    const t = toSec(k.time);
    if (!isFinite(t) || !isFinite(k.close)) continue;
    base.t.push(t); base.o.push(+k.open); base.h.push(+k.high); base.l.push(+k.low); base.c.push(+k.close);
  }
  if (base.c.length < 80) return null;
  const ladder = readingLadder(baseSec);
  const lastOpen = base.t[base.t.length - 1];
  const now = lastOpen + baseSec;
  const px = base.c[base.c.length - 1];
  const tfBars = ladder.map((L, f) => tail(aggregate(base, L.sec, baseSec, lastOpen), NBARS[f]));
  const atrs = tfBars.map(atr14);
  let atrTop = atrs[2] || atrs[1] * 1.7 || atrs[0] * 3.7;
  if (!(atrTop > 0)) return null;

  const levels: SRLevel[] = []; const trendByTf: MarketReading["trendByTf"] = [];
  ladder.forEach((L, f) => {
    const b = tfBars[f];
    if (b.c.length < MINBARS[f] || !(atrs[f] > 0)) { trendByTf.push({ tf: L.name, trend: "?" }); return; }
    const P = pivots(b, SWING_K[f] * atrs[f], now, baseSec);
    trendByTf.push({ tf: L.name, trend: trendOf(P) });
    for (const x of levelsForTf(b, P, atrs[f], px, now, baseSec, atrTop, L.name)) { const { rank, ...lv } = x; levels.push(lv); }
  });
  levels.sort((a, b) => b.price - a.price);

  const sup = levels.filter(x => x.side === "support").sort((a, b) => b.price - a.price)[0] ?? null;
  const res = levels.filter(x => x.side === "resistance").sort((a, b) => a.price - b.price)[0] ?? null;
  const i = base.c.length - 1;
  const tfIdx = (tf: string) => ladder.findIndex(L => L.name === tf);
  const touched = levels.filter(x => { const tol = TOL_ATR * (atrs[tfIdx(x.tf)] || 0); return base.h[i] >= x.price - tol && base.l[i] <= x.price + tol; })
    .sort((a, b) => (b.tier === "A" ? 1 : 0) - (a.tier === "A" ? 1 : 0) || tfIdx(b.tf) - tfIdx(a.tf))[0] ?? null;

  const ex = extremes(base);
  const os = ex.filter(e => e.state === "oversold").length, ob = ex.filter(e => e.state === "overbought").length;
  const extremeBias: MarketReading["extremeBias"] = os && ob ? "mixed" : os ? "oversold" : ob ? "overbought" : "none";

  const f = (x: number) => x.toFixed(decimals);
  const tr = (t: string) => t === "UP" ? "صاعد" : t === "DOWN" ? "هابط" : t === "RANGE" ? "عرضي" : "غير محدد";
  const summary: string[] = [];
  summary.push(`اتجاه البنية (قمم/قيعان): ${trendByTf.map(x => `${x.tf} ${tr(x.trend)}`).join(" | ")}`);
  if (res) summary.push(`أقرب مقاومة: ${f(res.price)} (${res.tf}، درجة ${res.tier}، z=${res.z}، ${res.distAtr} ATR)`);
  else summary.push("لا مقاومة ذات دلالة إحصائية قريبة");
  if (sup) summary.push(`أقرب دعم: ${f(sup.price)} (${sup.tf}، درجة ${sup.tier}، z=${sup.z}، ${sup.distAtr} ATR)`);
  else summary.push("لا دعم ذا دلالة إحصائية قريب");
  if (touched) summary.push(`آخر شمعة تلامس ${touched.side === "support" ? "دعم" : "مقاومة"} ${touched.tf} درجة ${touched.tier} عند ${f(touched.price)}`);
  const hot = ex.filter(e => e.state);
  summary.push(hot.length
    ? `قيم متطرفة: ${hot.map(e => `${e.label} = ${e.value} (${e.state === "oversold" ? "تشبع بيعي" : "تشبع شرائي"})`).join("، ")}`
    : "لا قيم متطرفة حالياً");
  return { tfs: [ladder[0].name, ladder[1].name, ladder[2].name], levels, nearestSupport: sup, nearestResistance: res, atLevel: touched,
    trendByTf, extremes: ex, extremeBias, summary, evidenceNote: EVIDENCE_NOTE };
}

/** Compact Arabic text block (for the AI prompt and the Telegram message). */
export function readingText(r: MarketReading | null, decimals = 5): string {
  if (!r) return "";
  const f = (x: number) => x.toFixed(decimals);
  const lv = r.levels.length
    ? r.levels.map(x => `  • ${x.side === "resistance" ? "مقاومة" : "دعم"} ${x.tf} ${f(x.price)} — درجة ${x.tier} (z=${x.z}، ${x.touches} لمسات، ${x.distAtr} ATR)`).join("\n")
    : "  • لا مستويات ذات دلالة إحصائية قريبة من السعر";
  return `📐 قراءة السوق (${r.tfs.join(" / ")}) — وصفية وليست إشارة\n${r.summary.map(s => `  ${s}`).join("\n")}\nالمستويات:\n${lv}\nℹ️ ${r.evidenceNote}`;
}
