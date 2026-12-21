/** Pure, causal analysis. Times are UTC seconds at candle OPEN. Only closed bars enter. */
export type Bar = { t: number; o: number; h: number; l: number; c: number };
export type Dir = -1 | 0 | 1;
export type Tick = { at: number; bid: number };
export const sign = (n: number): Dir => (n > 0 ? 1 : n < 0 ? -1 : 0);
export const nameOf = (s: number) => (s < 60 ? s + "s" : s / 60 + "m");
export const scales: Record<number, number[]> = {
  5: [5, 15, 30, 60],
  10: [10, 30, 60, 120],
  15: [15, 30, 60, 180],
  30: [30, 60, 120, 300],
  60: [30, 60, 120, 300],
  120: [60, 120, 180, 300],
  180: [60, 180, 300, 900],
  300: [120, 300, 900, 1800],
  900: [300, 900, 1800, 3600],
};
const ladder = [5, 10, 15, 30, 60, 120, 180, 300, 900, 1800];
export function neighbors(s: number) {
  const i = ladder.indexOf(s);
  return [ladder[i - 1] ?? null, ladder[i + 1]] as const;
}
export function required(s: number) {
  return [...new Set([...scales[s], ...neighbors(s).filter((x): x is number => !!x)])];
}
export function validBar(b: Bar) {
  return (
    [b.t, b.o, b.h, b.l, b.c].every(Number.isFinite) &&
    b.l > 0 &&
    b.l <= Math.min(b.o, b.c) &&
    b.h >= Math.max(b.o, b.c)
  );
}
// Never warm up an indicator across a gap, even before the minimum 60-bar window.
export function contiguous(b: Bar[], sec: number) {
  let i = b.length;
  while (i > 0 && validBar(b[i - 1]) && b[i - 1].t % sec === 0 && (i === b.length || b[i].t - b[i - 1].t === sec))
    i--;
  return b.slice(i);
}
export function quality(b: Bar[], sec: number, now: number, min = 60) {
  if (b.length < min) return "warming";
  if (b[b.length - 1].t !== Math.floor(now / sec) * sec - sec) return "late";
  for (let i = b.length - min; i < b.length; i++) {
    if (!validBar(b[i]) || b[i].t % sec || (i > b.length - min && b[i].t - b[i - 1].t !== sec)) return "gap";
  }
  return "ready";
}
export function rollup(b: Bar[], from: number, to: number, now: number) {
  const out: Bar[] = [];
  if (to % from) return out;
  const n = to / from;
  for (let i = 0; i + n <= b.length; i++) {
    const x = b[i];
    if (x.t % to || x.t + to > now) continue;
    const part = b.slice(i, i + n);
    if (!part.every((v, k) => v.t === x.t + k * from && validBar(v))) continue;
    out.push({
      t: x.t,
      o: x.o,
      h: Math.max(...part.map((v) => v.h)),
      l: Math.min(...part.map((v) => v.l)),
      c: part[n - 1].c,
    });
    i += n - 1;
  }
  return out;
}
export function fromTicks(ticks: Tick[], sec: number, now: number) {
  const out: Bar[] = [];
  for (const { at, bid } of ticks) {
    const t = Math.floor(at / 1000 / sec) * sec;
    if (t + sec > now || !(bid > 0)) continue;
    const x = out[out.length - 1];
    if (!x || x.t < t) out.push({ t, o: bid, h: bid, l: bid, c: bid });
    else if (x.t === t) {
      x.h = Math.max(x.h, bid);
      x.l = Math.min(x.l, bid);
      x.c = bid;
    }
  }
  return out;
}
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const high = (b: Bar[]) => Math.max(...b.map((x) => x.h));
const low = (b: Bar[]) => Math.min(...b.map((x) => x.l));
function ema(c: number[], n: number) {
  let e = c[0];
  for (let i = 1; i < c.length; i++) e += ((c[i] - e) * 2) / (n + 1);
  return e;
}
function atr(b: Bar[], n = 14) {
  return mean(
    b.slice(-n).map((x, i) => {
      const prev = b[b.length - n + i - 1].c;
      return Math.max(x.h, prev) - Math.min(x.l, prev);
    }),
  );
}
export function quiet(b: Bar[]) {
  if (b.length < 30) return true;
  const a = atr(b),
    w = b.slice(-20);
  return (
    !(a > 0) ||
    w.filter((x) => x.h > x.l).length < 5 ||
    (mean(w.map((x) => Math.abs(x.c - x.o))) < a * 0.25 && high(w) - low(w) < 3 * a)
  );
}
/** A frame confirms recent movement. No price from the forming bucket. */
export function impulse(b: Bar[]): Dir {
  if (quiet(b)) return 0;
  const c = b.slice(-32).map((x) => x.c);
  const fast = ema(c, 3),
    slow = ema(c, 8);
  return sign(fast - slow) === sign(c[c.length - 1] - c[c.length - 3]) ? sign(fast - slow) : 0;
}
export function pressure(ticks: Tick[]) {
  const at = ticks.length ? ticks[ticks.length - 1].at : 0;
  const w = ticks.filter((t) => t.at >= at - 10000);
  const measure = (a: Tick[]) => {
    let up = 0,
      down = 0,
      path = 0;
    for (let i = 1; i < a.length; i++) {
      const d = a[i].bid - a[i - 1].bid;
      path += Math.abs(d);
      if (d > 0) up++;
      else if (d < 0) down++;
    }
    const net = a.length ? a[a.length - 1].bid - a[0].bid : 0;
    return { up, down, efficiency: path ? net / path : 0 };
  };
  const curr = measure(w.filter((x) => x.at >= at - 5000)),
    prev = measure(w.filter((x) => x.at < at - 5000));
  const m = measure(w);
  return {
    ...m,
    rate: w.length / 10,
    acceleration: curr.efficiency - prev.efficiency,
    stalled: m.up + m.down >= 6 && Math.abs(m.efficiency) < 0.15,
  };
}
function rsi(c: number[], n: number) {
  let up = 0,
    down = 0;
  return c.map((x, i) => {
    const d = i ? x - c[i - 1] : 0;
    up += (Math.max(d, 0) - up) / n;
    down += (Math.max(-d, 0) - down) / n;
    return up + down ? (100 * up) / (up + down) : 50;
  });
}
function stretch(b: Bar[]) {
  const c = b.map((x) => x.c);
  const sets = [2, 3, 5, 7].map((n) => rsi(c, n));
  const n = c.length - 1;
  const quantile = (a: number[], q: number) => a[Math.floor(q * (a.length - 1))];
  const extremes = sets.map((s) => {
    const hist = s.slice(-62, -2).sort((a, z) => a - z);
    const lo = Math.min(30, quantile(hist, 0.12)),
      hi = Math.max(70, quantile(hist, 0.88));
    return s[n - 1] <= lo ? 1 : s[n - 1] >= hi ? -1 : 0;
  });
  const stoch = [3, 5, 8, 13].map((k) => {
    const w = b.slice(-k - 1, -1),
      span = high(w) - low(w);
    return span ? (100 * (c[n - 1] - low(w))) / span : 50;
  });
  const delta = sets.map((s) => s[n] - s[n - 1]);
  return {
    dir: unanimous(extremes),
    exit: unanimous(delta.map(sign)),
    stoch: unanimous(stoch.map((k) => (k < 25 ? 1 : k > 75 ? -1 : 0))),
    values: sets.map((s) => Math.round(s[n])),
    stochValues: stoch.map(Math.round),
  };
}
export function unanimous(v: number[]): Dir {
  return v.length && (v[0] === 1 || v[0] === -1) && v.every((x) => x === v[0]) ? sign(v[0]) : 0;
}
type Zone = {
  price: number;
  frames: number[];
  touches: number;
  last: number;
  reaction: number;
  line: boolean;
  flipped: boolean;
};
/** Confirmed pivots and projected channel boundaries. Reserve the last two bars for the setup and trigger. */
export function zones(data: Map<number, Bar[]>, sec: number, a: number, px: number) {
  const out: Zone[] = [];
  for (const s of scales[sec]) {
    const b = data.get(s)!.slice(-60, -2);
    for (const side of [1, -1]) {
      const pivots: { p: number; i: number }[] = [];
      const price = (x: Bar) => (side > 0 ? x.l : x.h);
      const add = (p: number, i: number, line: boolean) => {
        if (Math.abs(p - px) > 4 * a) return;
        let z = out.find((v) => Math.abs(v.price - p) <= 0.28 * a);
        if (!z) {
          z = { price: p, frames: [], touches: 0, last: 0, reaction: 0, line: false, flipped: false };
          out.push(z);
        }
        if (!z.frames.includes(s)) z.frames.push(s);
        z.line ||= line;
        z.flipped ||= side * (px - p) < 0 && Math.abs(px - p) > 0.1 * a;
        if (!line) {
          z.touches++;
          z.last = Math.max(z.last, b[i].t);
          z.reaction = Math.max(z.reaction, (side * (b[i + 2].c - p)) / a);
        }
      };
      for (let i = 2; i < b.length - 2; i++) {
        if ([i - 2, i - 1, i + 1, i + 2].every((j) => side * (price(b[j]) - price(b[i])) > 0)) {
          pivots.push({ p: price(b[i]), i });
          add(price(b[i]), i, false);
        }
      }
      if (pivots.length >= 2) {
        const [x, y] = pivots.slice(-2);
        const slope = (y.p - x.p) / (y.i - x.i);
        if (y.i - x.i >= 4 && Math.abs(slope) < a) add(y.p + slope * (b.length + 1 - y.i), y.i, true);
      }
    }
  }
  return out
    .filter((z) => z.touches >= 2 || (z.line && z.touches > 0))
    .sort((x, y) => Math.abs(x.price - px) - Math.abs(y.price - px));
}

export function evaluate(data: Map<number, Bar[]>, sec: number) {
  const b = data.get(sec)!.slice(-90),
    current = b[b.length - 1],
    prev = b[b.length - 2];
  const prior = b.slice(0, -1),
    c = prior.map((x) => x.c),
    a = atr(prior);
  const [lo, hi] = neighbors(sec);
  const lower = lo ? impulse(data.get(lo)!) : null,
    higher = impulse(data.get(hi)!);
  const body = current.c - current.o,
    dir = sign(body);
  const bands = [2, 3, 5, 8, 13, 21, 34];
  const ribbon = bands.map((n) => ema(c, n)),
    before = bands.map((n) => ema(c.slice(0, -1), n));
  const width = (v: number[]) => Math.max(...v) - Math.min(...v);
  const slope = ribbon.map((x, i) => x - before[i]);
  const accel = ema(c, 3) - 2 * before[1] + ema(c.slice(0, -2), 3);
  const trend = unanimous([sign(ribbon[4] - ribbon[5]), sign(ribbon[5] - ribbon[6]), sign(slope[5])]);
  const osc = stretch(b);
  const levels = zones(data, sec, a, current.c);
  const near = levels.find(
    (z) =>
      z.frames.length >= 2 &&
      Math.abs(z.price - current.c) <= 1.3 * a &&
      dir * (current.c - z.price) > 0 &&
      (dir > 0
        ? Math.min(prev.l, current.l) <= z.price + 0.25 * a
        : Math.max(prev.h, current.h) >= z.price - 0.25 * a),
  );
  const wall = levels.find(
    (z) =>
      dir * (z.price - current.c) > 0.05 * a && dir * (z.price - current.c) < 0.45 * a && z.frames.length >= 2,
  );
  const range = prior.slice(-21, -1);
  const bound = dir > 0 ? low(range) : high(range);
  const sweep = dir > 0 ? prev.l < bound - 0.05 * a : prev.h > bound + 0.05 * a;
  const base = prior.slice(-8);
  const edge = dir > 0 ? high(base) : low(base);
  const crossed = ribbon.filter(
    (x, i) =>
      i > 0 &&
      dir * (ribbon[i - 1] - x) <= 0 &&
      dir * (ema([...c, current.c], bands[i - 1]) - ema([...c, current.c], bands[i])) > 0,
  ).length;
  const pivot = dir > 0 ? Math.min(prev.l, current.l) : Math.max(prev.h, current.h);
  const sameRun = prior.slice(-3).every((x) => sign(x.c - x.o) === -dir);
  const turned = dir * (current.c - prev.c) > 0;
  const threshold = sec < 60 ? 0.12 : 0.16;
  const checks = (name: string, tests: Record<string, boolean>) => {
    const failed = Object.keys(tests).filter((k) => !tests[k]);
    return { name, failed, total: Object.keys(tests).length, dir: failed.length ? 0 : dir };
  };
  const routes = [
    checks("الانعكاس المتطرف", {
      "تشبّع سابق": osc.dir === dir && osc.stoch === dir,
      "خروج RSI": osc.exit === dir,
      "امتداد أو إرهاق": sameRun || dir * (ribbon[4] - prev.c) > 1.4 * a,
      "رفض مستوى مشترك": !!near && dir * (current.c - pivot) > 0.55 * a,
      "عودة السعر": turned,
    }),
    checks("التصحيح مع الاتجاه", {
      "اتجاه 13/21/34": trend === dir,
      "تصحيح سابق": dir * (prev.c - prev.o) < 0 && dir * (prev.c - ribbon[2]) < 0,
      "ارتكاز مشترك": !!near,
      "استعادة EMA5": dir * (current.c - ribbon[2]) > 0 && turned,
      "تحول الزخم": osc.exit === dir,
    }),
    checks("الاختراق الكاذب", {
      "تجاوز حد سابق": sweep,
      "عودة داخل النطاق": dir * (current.c - bound) > 0.08 * a,
      "رفض القمة أو القاع": dir * (prev.c - pivot) > 0.35 * a && dir * (current.c - pivot) > 0.7 * a,
      "تأكيد الحركة": turned && osc.exit === dir,
    }),
    checks("الخروج من الانضغاط", {
      "انكماش النطاق": atr(prior, 6) < 0.85 * atr(prior, 28) && high(base) - low(base) < 3.5 * a,
      "تقارب المتوسطات": width(ribbon.slice(0, 4)) < 0.65 * a,
      "إغلاق خارج النطاق": dir * (current.c - edge) > 0.08 * a,
      "توسّع مؤكد": Math.abs(body) > 0.65 * a && (crossed >= 2 || dir * (current.c - ribbon[2]) > 0.8 * a),
    }),
  ];
  const blockers: string[] = [];
  if (quiet(b)) blockers.push("حركة ضعيفة");
  if (!dir || Math.abs(body) < threshold * a || !turned) blockers.push("الشمعة لم تؤكد الاتجاه");
  if (wall) blockers.push("مستوى معاكس قريب");
  if (lo && lower !== dir) blockers.push("الفريم الأدنى غير متفق");
  if (higher !== dir) blockers.push("الفريم الأعلى غير متفق");
  const matched = routes.filter((x) => x.dir !== 0);
  if (!matched.length) blockers.push("لا استراتيجية مكتملة");
  const frameDir = matched.length ? unanimous(matched.map((x) => x.dir)) : 0;
  return {
    dir: blockers.length ? (0 as Dir) : frameDir,
    frameDir,
    lower,
    higher,
    trend,
    osc,
    levels,
    blockers,
    routes,
    strategy: matched.map((x) => x.name).join(" + "),
    a,
    body,
    slope: slope[1],
    accel,
    crossed,
    widening: width(ribbon) > width(before),
    near,
    bar: current,
  };
}
export const basket = [5, 15, 30, 60, 120, 180, 300, 900];
export type SuperFrame = { sec: number; votes: number[]; confirms: number[]; flat: boolean };
export function selectSuper(frames: SuperFrame[], strict = false) {
  if (
    frames.length !== basket.length ||
    !basket.every((s) => frames.some((f) => f.sec === s && f.votes.length === 4 && f.confirms.length === 4))
  )
    return null;
  const list = frames.map((f) => ({ ...f, score: f.flat ? 0 : f.votes.reduce((a, x) => a + x, 0) }));
  for (const dir of [1, -1] as const) {
    const side = list.filter((f) => sign(f.score) === dir);
    if (side.length < 5) continue;
    for (const f of side.sort((x, y) => x.sec - y.sec)) {
      const count = f.votes.filter((x) => x === dir).length;
      const confirms = f.confirms.filter((x) => x === dir).length;
      if (count >= 3 && (strict ? confirms >= 3 : !f.confirms.includes(-dir)))
        return { dir, agree: side.length, sec: f.sec, count, confirms, list };
    }
  }
  return null;
}

// Legacy readings are retained for SUPER and for baseline comparisons.
const emaSeries = (c: number[], n: number): number[] => {
  const out = new Array(c.length);
  const k = 2 / (n + 1);
  out[0] = c[0];
  for (let i = 1; i < c.length; i++) out[i] = c[i] * k + out[i - 1] * (1 - k);
  return out;
};
/** Wilder RSI series, identical to the research script (au/ad start at 0). */
function rsiLastW(c: number[], n: number): number {
  let au = 0,
    ad = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    au = (au * (n - 1) + Math.max(d, 0)) / n;
    ad = (ad * (n - 1) + Math.max(-d, 0)) / n;
  }
  return 100 - 100 / (1 + au / (ad === 0 ? 1e-12 : ad));
}
export interface FusionVote {
  key: string;
  label: string;
  vote: -1 | 0 | 1;
  detail: string;
  measured: string;
}
// frameSec tunes SENSITIVITY only: seconds frames (<60s) are unmeasured and noisier, so their
// extreme/push triggers are relaxed to react faster. 1m/5m (>=60s) keep the EXACT measured thresholds.
export function fusionEngines(b: Bar[], frameSec = 60): { votes: FusionVote[]; score: number } {
  const micro = frameSec < 60;
  const n = b.length;
  const votes: FusionVote[] = [];
  const last = b[n - 1];
  const flat = !last || last.h === last.l || n < 60;
  const c = b.map((x) => x.c);
  // E1 fast EMA ribbon 3/5/8/13/21 becomes fully ordered on THIS candle -> fade it
  const E = [3, 5, 8, 13, 21].map((k) => emaSeries(c, k));
  const ord = (i: number, up: boolean) =>
    E.every((e, j) => j === 4 || (up ? e[i] > E[j + 1][i] : e[i] < E[j + 1][i]));
  let e1 = 0;
  if (!flat) {
    if (ord(n - 1, true) && !ord(n - 2, true)) e1 = 1;
    else if (ord(n - 1, false) && !ord(n - 2, false)) e1 = -1;
  }
  votes.push({
    key: "f_ribbon",
    label: "اندماج المتوسطات 3/5/8/13/21",
    vote: -e1 as -1 | 0 | 1,
    detail:
      e1 > 0
        ? "اكتمل ترتيب صاعد الآن ← ارتداد هابط"
        : e1 < 0
          ? "اكتمل ترتيب هابط الآن ← ارتداد صاعد"
          : "لا ترتيب جديد",
    measured: "قراءة فنية تجريبية",
  });
  // E1b >= 3 fast-EMA pair crosses on the same candle -> fade
  const pairs = [
    [0, 1],
    [0, 2],
    [1, 2],
    [1, 3],
    [2, 3],
    [2, 4],
    [3, 4],
  ];
  let cu = 0,
    cd = 0;
  for (const [a, z] of pairs) {
    const d0 = E[a][n - 2] - E[z][n - 2],
      d1 = E[a][n - 1] - E[z][n - 1];
    if (d0 <= 0 && d1 > 0) cu++;
    if (d0 >= 0 && d1 < 0) cd++;
  }
  const crossMin = micro ? 2 : 3; // seconds frames: 2 simultaneous crosses already matter
  const e1b = flat ? 0 : cu >= crossMin ? 1 : cd >= crossMin ? -1 : 0;
  votes.push({
    key: "f_cross",
    label: "تقاطعات متزامنة لمتوسطات سريعة",
    vote: -e1b as -1 | 0 | 1,
    detail: e1b
      ? `${e1b > 0 ? cu : cd} تقاطعات ${e1b > 0 ? "صاعدة" : "هابطة"} على نفس الشمعة ← ارتداد`
      : `تقاطعات: ${cu} صاعد / ${cd} هابط`,
    measured: "قراءة فنية تجريبية",
  });
  // E2 RSI 2/3/5/7 all extreme -> reversal (micro frames: slightly looser bands so they fire in fast moves)
  const r = [2, 3, 5, 7].map((k) => rsiLastW(c, k));
  const lo = micro ? [10, 15, 25, 30] : [5, 10, 20, 25],
    hi = micro ? [90, 85, 75, 70] : [95, 90, 80, 75];
  const e2 = flat
    ? 0
    : r[0] < lo[0] && r[1] < lo[1] && r[2] < lo[2] && r[3] < lo[3]
      ? 1
      : r[0] > hi[0] && r[1] > hi[1] && r[2] > hi[2] && r[3] > hi[3]
        ? -1
        : 0;
  votes.push({
    key: "f_rsi",
    label: "اندماج RSI 2/3/5/7",
    vote: e2 as -1 | 0 | 1,
    detail: `${r.map((x) => x.toFixed(0)).join(" / ")}${e2 > 0 ? " ← تشبع بيعي جماعي" : e2 < 0 ? " ← تشبع شرائي جماعي" : ""}`,
    measured: "قراءة فنية تجريبية",
  });
  // E4b trend power: signed body / ATR(EMA14 of TR) over 10 candles > 4 -> fade the push
  const tr = b.map((x, i) =>
    i === 0 ? x.h - x.l : Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)),
  );
  const A = emaSeries(tr, 14);
  let tp = 0;
  for (let i = Math.max(0, n - 10); i < n; i++) tp += A[i] > 0 ? (b[i].c - b[i].o) / A[i] : 0;
  const pushMin = micro ? 3 : 4; // seconds frames: a 3-ATR push is already an over-extension
  const e4 = flat ? 0 : tp > pushMin ? 1 : tp < -pushMin ? -1 : 0;
  votes.push({
    key: "f_power",
    label: "قوة ضغط الاتجاه (10 شموع)",
    vote: -e4 as -1 | 0 | 1,
    detail: `${tp >= 0 ? "+" : ""}${tp.toFixed(1)} ATR${e4 ? " ← دفع مفرط، ارتداد" : ""}`,
    measured: "قراءة فنية تجريبية",
  });
  // Info only (measured no edge either way): Stochastic 5/8/14 fusion
  const st = (k: number) => {
    const s = b.slice(-k);
    const hh = Math.max(...s.map((x) => x.h)),
      ll = Math.min(...s.map((x) => x.l));
    return hh === ll ? 50 : (100 * (last.c - ll)) / (hh - ll);
  };
  const ks = [5, 8, 14].map(st);
  votes.push({
    key: "f_stoch",
    label: "اندماج ستوكاستيك 5/8/14",
    vote: 0,
    detail: `${ks.map((x) => x.toFixed(0)).join(" / ")} (للعرض فقط)`,
    measured: "قراءة فنية تجريبية",
  });
  const score = votes.reduce((a, v) => a + v.vote, 0);
  return { votes, score };
}

const smaLast = (c: number[], n: number) => {
  const s = c.slice(-n);
  return s.reduce((a, x) => a + x, 0) / s.length;
};
const stdevLast = (c: number[], n: number) => {
  const s = c.slice(-n);
  const m = s.reduce((a, x) => a + x, 0) / s.length;
  return Math.sqrt(s.reduce((a, x) => a + (x - m) ** 2, 0) / s.length);
};
function rsiSeriesW(c: number[], n: number): number[] {
  const out = new Array(c.length).fill(50);
  let au = 0,
    ad = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    au = (au * (n - 1) + Math.max(d, 0)) / n;
    ad = (ad * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = 100 - 100 / (1 + au / (ad === 0 ? 1e-12 : ad));
  }
  return out;
}
// Frame tiers — small frames (seconds, 1m, 2m) are noisier and move faster, so they get
// SHORTER, more sensitive windows and tighter triggers; larger frames keep standard values.
export type FrameTier = "micro" | "small" | "normal";
export const frameTier = (sec: number): FrameTier => (sec < 60 ? "micro" : sec <= 120 ? "small" : "normal");
interface ConfParams {
  bbN: number;
  bbK: number;
  divW: number;
  runMin: number;
  wick: number;
  divGap: number;
}
const confParams = (tier: FrameTier): ConfParams =>
  tier === "micro"
    ? { bbN: 14, bbK: 1.8, divW: 14, runMin: 4, wick: 0.5, divGap: 1.5 }
    : tier === "small"
      ? { bbN: 16, bbK: 1.9, divW: 18, runMin: 4, wick: 0.52, divGap: 2 }
      : { bbN: 20, bbK: 2.0, divW: 22, runMin: 5, wick: 0.55, divGap: 3 };

export interface ConfluenceSig {
  key: string;
  label: string;
  vote: -1 | 0 | 1;
  detail: string;
}
export function confluenceEngines(b: Bar[], frameSec = 60): { signals: ConfluenceSig[]; net: number } {
  const p = confParams(frameTier(frameSec));
  const n = b.length,
    sigs: ConfluenceSig[] = [];
  const last = b[n - 1],
    c = b.map((x) => x.c);
  const flat = !last || n < p.bbN || last.h === last.l;
  // c_bb — Bollinger stretch (window/σ tighter on small frames)
  {
    let vote: -1 | 0 | 1 = 0,
      detail = "داخل النطاق";
    if (!flat) {
      const m = smaLast(c, p.bbN),
        sd = stdevLast(c, p.bbN) || 1e-12,
        up = m + p.bbK * sd,
        lo = m - p.bbK * sd;
      const pb = (last.c - lo) / (up - lo); // %b
      if (last.c >= up) {
        vote = -1;
        detail = `فوق النطاق العلوي (%b ${(pb * 100).toFixed(0)}) ← ارتداد هابط`;
      } else if (last.c <= lo) {
        vote = 1;
        detail = `تحت النطاق السفلي (%b ${(pb * 100).toFixed(0)}) ← ارتداد صاعد`;
      } else detail = `%b ${(pb * 100).toFixed(0)}`;
    }
    sigs.push({ key: "c_bb", label: `بولينجر (${p.bbN},${p.bbK})`, vote, detail });
  }
  // c_div — RSI divergence (shorter RSI + window on small frames for faster response)
  {
    let vote: -1 | 0 | 1 = 0,
      detail = "لا دايفرجنس";
    const rsN = frameTier(frameSec) === "micro" ? 7 : frameTier(frameSec) === "small" ? 9 : 14;
    const W = Math.min(p.divW, n);
    if (W >= 10) {
      const seg = b.slice(-W),
        rs = rsiSeriesW(c, rsN).slice(-W),
        h = Math.floor(W / 2);
      const amax = (a: number[]) => a.reduce((bi, v, i) => (v > a[bi] ? i : bi), 0);
      const amin = (a: number[]) => a.reduce((bi, v, i) => (v < a[bi] ? i : bi), 0);
      const hiA = amax(seg.slice(0, h).map((x) => x.h)),
        hiB = h + amax(seg.slice(h).map((x) => x.h));
      const loA = amin(seg.slice(0, h).map((x) => x.l)),
        loB = h + amin(seg.slice(h).map((x) => x.l));
      if (seg[hiB].h > seg[hiA].h && rs[hiB] < rs[hiA] - p.divGap) {
        vote = -1;
        detail = `قمة أعلى وRSI${rsN} أدنى (${rs[hiA].toFixed(0)}→${rs[hiB].toFixed(0)}) ← دايفرجنس هابط`;
      } else if (seg[loB].l < seg[loA].l && rs[loB] > rs[loA] + p.divGap) {
        vote = 1;
        detail = `قاع أدنى وRSI${rsN} أعلى (${rs[loA].toFixed(0)}→${rs[loB].toFixed(0)}) ← دايفرجنس صاعد`;
      }
    }
    sigs.push({ key: "c_div", label: "دايفرجنس RSI", vote, detail });
  }
  // c_rej — rejection wick at a local extreme
  {
    let vote: -1 | 0 | 1 = 0,
      detail = "لا ذيل رفض";
    if (!flat) {
      const range = last.h - last.l,
        body = Math.abs(last.c - last.o);
      const upper = last.h - Math.max(last.o, last.c),
        lower = Math.min(last.o, last.c) - last.l;
      const w = b.slice(-Math.min(20, n)),
        hi = Math.max(...w.map((x) => x.h)),
        lo = Math.min(...w.map((x) => x.l));
      if (range > 0 && upper > p.wick * range && upper > 2 * body && last.h >= hi - 1e-12) {
        vote = -1;
        detail = "ذيل علوي يرفض القمة ← هابط";
      } else if (range > 0 && lower > p.wick * range && lower > 2 * body && last.l <= lo + 1e-12) {
        vote = 1;
        detail = "ذيل سفلي يرفض القاع ← صاعد";
      }
    }
    sigs.push({ key: "c_rej", label: "ذيل الرفض (Pin)", vote, detail });
  }
  // c_run — consecutive same-colour exhaustion (fewer candles trigger it on small frames)
  {
    let vote: -1 | 0 | 1 = 0,
      cnt = 0,
      detail = "لا تتابع";
    if (!flat) {
      const col = (x: Bar) => Math.sign(x.c - x.o),
        k = col(last);
      if (k !== 0) {
        cnt = 1;
        for (let i = n - 2; i >= 0 && col(b[i]) === k; i--) cnt++;
      }
      if (cnt >= p.runMin) {
        vote = (k > 0 ? -1 : 1) as -1 | 1;
        detail = `${cnt} شموع ${k > 0 ? "خضراء" : "حمراء"} متتالية ← إرهاق، ارتداد`;
      } else detail = `${cnt} متتالية`;
    }
    sigs.push({ key: "c_run", label: "إرهاق التتابع", vote, detail });
  }
  return { signals: sigs, net: sigs.reduce((a, s) => a + s.vote, 0) };
}
