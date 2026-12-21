/** HAYO Signal Bot. Closed bars, one shared technical decision, optional AI confirmation. */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { fetchOhlcFallback, dropFormingCandle, isFxMarketOpen } from "./market-data";
import { startLiveFeed, liveTick, recentTicks } from "./live-feed";
import {
  OTC_PAIRS,
  quotexCandles,
  startQuotexFeed,
  quotexStatus,
  onOtcRegistered,
  otcAssetOpen,
  otcHealth,
  otcEnsure,
  otcWant,
} from "./quotex-feed";
import {
  type Bar,
  type Dir,
  basket,
  nameOf,
  required,
  neighbors,
  evaluate,
  fusionEngines,
  confluenceEngines,
  pressure,
  quiet,
  contiguous,
  quality,
  rollup,
  fromTicks,
  selectSuper,
  sign,
} from "./signal-engine";
import { deliver, telegramState, setTelegramMarket, initDelivery, acceptsMarket } from "./signal-delivery";
export { setTelegramMarket };
export { fusionEngines, confluenceEngines, frameTier } from "./signal-engine";
import { callProvider, hasNativeKey, type AIProvider } from "./providers";

export const BOT_PAIRS: Record<string, string> = {
  EURUSD: "EUR/USD",
  GBPUSD: "GBP/USD",
  USDJPY: "USD/JPY",
  GBPJPY: "GBP/JPY",
  USDCHF: "USD/CHF",
  AUDUSD: "AUD/USD",
  NZDUSD: "NZD/USD",
  USDCAD: "USD/CAD",
  EURGBP: "EUR/GBP",
  EURJPY: "EUR/JPY",
  EURCHF: "EUR/CHF",
  AUDCAD: "AUD/CAD",
  XAUUSD: "XAU/USD",
  XAGUSD: "XAG/USD",
  BTCUSD: "BTC/USD",
  ETHUSD: "ETH/USD", // crypto: trades 24/7 (Binance live)
};
// Only supported Quotex symbols are registered. Never alias a live pair.
onOtcRegistered((pair, symbol) => {
  BOT_PAIRS[pair] = symbol;
});
export const BOT_FRAMES: Record<string, number> = {
  "5s": 5,
  "10s": 10,
  "15s": 15,
  "30s": 30,
  "1m": 60,
  "2m": 120,
  "3m": 180,
  "5m": 300,
  "15m": 900,
};
export type BotFrame = keyof typeof BOT_FRAMES;
// Keep the published SUPER rule at 5/8. 10s remains available to manual/scanner
// users but is excluded from this fixed basket to avoid silently changing its denominator.
export const SUPER_FRAMES: BotFrame[] = basket.map(nameOf);

const PAYOUT = Number(process.env.HAYO_BOT_PAYOUT ?? 0.85);
export const BREAKEVEN_WR = 1 / (1 + PAYOUT);

export interface BotReading {
  key: string;
  label: string;
  value: string;
  lean: -1 | 0 | 1;
}
export interface BotTrade {
  id: number;
  pair: string;
  frame: string;
  frameSec: number;
  durationSec: number;
  direction: "HIGHER" | "LOWER";
  confidence: number;
  entry: number;
  entryAt: number;
  expiryAt: number;
  exitPrice: number | null;
  status: "open" | "win" | "loss" | "tie" | "void";
  approx: boolean;
  source: string;
  provider: string;
  reason: string;
  readings: BotReading[];
  durationBy: "frame" | "ai";
}

/** Crypto trades 24/7 — the bot and the scanner keep working on weekends with these. */
export const CRYPTO_PAIRS = new Set(["BTCUSD", "ETHUSD"]);
export const isOtc = (pair: string) => pair.endsWith("_OTC");
const otcLive = () => quotexStatus().status === "authorized";
// OTC: open only if Quotex does not flag the asset closed AND it ticks right now (per asset, not per feed)
export const pairOpen = (pair: string) =>
  isOtc(pair) ? otcLive() && otcAssetOpen(pair) : CRYPTO_PAIRS.has(pair) || isFxMarketOpen();
const basePair = (pair: string) => pair.replace(/_OTC$/, "");

const STD_BASES = new Set([
  "EURUSD",
  "GBPUSD",
  "USDJPY",
  "GBPJPY",
  "USDCHF",
  "AUDUSD",
  "NZDUSD",
  "USDCAD",
  "EURGBP",
  "EURJPY",
  "EURCHF",
  "AUDCAD",
  "XAUUSD",
  "XAGUSD",
  "BTCUSD",
  "ETHUSD",
]);
function dynDecimals(pair: string): number {
  const px = liveTick(BOT_PAIRS[pair] ?? "", 600_000)?.price ?? 0;
  return px >= 1000 ? 2 : px >= 100 ? 3 : px >= 10 ? 4 : 5;
}
export function decimalsOf(pair: string): number {
  if (isOtc(pair) && !STD_BASES.has(basePair(pair))) return dynDecimals(pair);
  pair = basePair(pair);
  return CRYPTO_PAIRS.has(pair) || pair === "XAUUSD" ? 2 : pair === "XAGUSD" ? 3 : pair.endsWith("JPY") ? 3 : 5;
}

// ── storage: Postgres when available, memory otherwise ──────────────────────
let schemaReady = false;
const mem: BotTrade[] = [];
async function ensureSchema(): Promise<void> {
  if (!db || schemaReady) return;
  await db.execute(
    sql.raw(`
    CREATE TABLE IF NOT EXISTS "signalBotTrades" (
      "id" serial PRIMARY KEY, "userId" integer, "pair" varchar(10) NOT NULL, "frame" varchar(4) NOT NULL,
      "frameSec" integer NOT NULL, "durationSec" integer NOT NULL, "durationBy" varchar(6) NOT NULL DEFAULT 'frame',
      "direction" varchar(6) NOT NULL, "confidence" integer NOT NULL DEFAULT 0,
      "entry" double precision NOT NULL, "entryAt" bigint NOT NULL, "expiryAt" bigint NOT NULL,
      "exitPrice" double precision, "status" varchar(6) NOT NULL DEFAULT 'open', "approx" boolean NOT NULL DEFAULT false,
      "source" varchar(24), "provider" varchar(24), "reason" text, "readings" text,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`),
  );
  await db.execute(
    sql.raw(`CREATE INDEX IF NOT EXISTS "signalBotTrades_user_entry" ON "signalBotTrades" ("userId", "entryAt")`),
  );
  schemaReady = true;
}
function rowToTrade(r: any): BotTrade {
  let readings: BotReading[] = [];
  try {
    readings = JSON.parse(r.readings || "[]");
  } catch {
    /* keep [] */
  }
  return {
    id: Number(r.id),
    pair: r.pair,
    frame: r.frame,
    frameSec: Number(r.frameSec),
    durationSec: Number(r.durationSec),
    direction: r.direction,
    confidence: Number(r.confidence),
    entry: Number(r.entry),
    entryAt: Number(r.entryAt),
    expiryAt: Number(r.expiryAt),
    exitPrice: r.exitPrice === null || r.exitPrice === undefined ? null : Number(r.exitPrice),
    status: r.status,
    approx: !!r.approx,
    source: r.source ?? "",
    provider: r.provider ?? "",
    reason: r.reason ?? "",
    readings,
    durationBy: r.durationBy === "ai" ? "ai" : "frame",
  };
}
async function insertTrade(userId: number, t: Omit<BotTrade, "id">): Promise<number> {
  if (db) {
    await ensureSchema();
    const res: any = await db.execute(sql`INSERT INTO "signalBotTrades"
      ("userId","pair","frame","frameSec","durationSec","durationBy","direction","confidence","entry","entryAt","expiryAt","status","source","provider","reason","readings")
      VALUES (${userId}, ${t.pair}, ${t.frame}, ${t.frameSec}, ${t.durationSec}, ${t.durationBy}, ${t.direction}, ${t.confidence},
              ${t.entry}, ${t.entryAt}, ${t.expiryAt}, 'open', ${t.source}, ${t.provider}, ${t.reason}, ${JSON.stringify(t.readings)})
      RETURNING "id"`);
    return Number((res.rows ?? res)[0]?.id ?? 0);
  }
  const id = mem.length + 1;
  mem.push({ ...t, id, ...({ userId } as any) });
  return id;
}
async function getTrade(userId: number, id: number): Promise<BotTrade | null> {
  if (db) {
    await ensureSchema();
    const res: any = await db.execute(
      sql`SELECT * FROM "signalBotTrades" WHERE "id" = ${id} AND "userId" = ${userId} LIMIT 1`,
    );
    const r = (res.rows ?? res)[0];
    return r ? rowToTrade(r) : null;
  }
  const t = mem.find((x) => x.id === id && (x as any).userId === userId);
  return t ? { ...t } : null;
}
async function listTrades(userId: number, sinceMs: number): Promise<BotTrade[]> {
  if (db) {
    await ensureSchema();
    const res: any = await db.execute(
      sql`SELECT * FROM "signalBotTrades" WHERE "userId" = ${userId} AND "entryAt" >= ${sinceMs} ORDER BY "entryAt" DESC, "id" DESC LIMIT 80`,
    );
    return (res.rows ?? res).map(rowToTrade).reverse();
  }
  return mem.filter((x) => (x as any).userId === userId && x.entryAt >= sinceMs).map((x) => ({ ...x }));
}

// Win/loss settlement was removed on the owner's request: the owner enters at a time of their own
// choosing (e.g. a 3-minute signal entered after 1/2/5 minutes), so a fixed-expiry verdict and its
// statistics are misleading. Signals are journaled as a LOG only — no win/loss, no streaks, no rates.

export interface SignalLog {
  since: number;
  trades: BotTrade[];
  breakevenWr: number;
}
/** Signal LOG (no win/loss stats) — a record of the signals the bot gave, newest first. */
export async function signalLog(userId: number, scope: "today" | "all"): Promise<SignalLog> {
  const since = scope === "today" ? new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z").getTime() : 0;
  const list = await listTrades(userId, since);
  return { since, trades: list.slice(-80).reverse(), breakevenWr: BREAKEVEN_WR };
}
export type MarketFilter = "live" | "otc" | "all";
const clock = () => Math.floor(Date.now() / 1000);
function fresh(pair: string, sec: number) {
  if (!pairOpen(pair)) return null;
  const t = liveTick(BOT_PAIRS[pair], Math.min(sec * 600, 5000));
  if (!t || !Number.isFinite(t.price) || (isOtc(pair) && !t.source.startsWith("quotex-"))) return null;
  return t;
}
const cache = new Map<string, { until: number; bars: Bar[] }>();
const pending = new Map<string, Promise<Bar[]>>();
async function loadFrame(pair: string, s: number, now: number): Promise<Bar[]> {
  const symbol = BOT_PAIRS[pair],
    key = pair + "|" + s;
  const hit = cache.get(key);
  if (hit && now < hit.until) return hit.bars;
  const inflight = pending.get(key);
  if (inflight) return inflight;
  const request = async () => {
    if (s === 120 || s === 180 || s === 1800) {
      const src = s === 1800 ? 900 : 60;
      return rollup(await loadFrame(pair, src, now), src, s, now);
    }
    const count = s === 60 ? 300 : s === 900 ? 200 : 150;
    if (isOtc(pair)) {
      const q = await quotexCandles(pair, s, count, 0);
      if (quality(q, s, now) === "ready") return q;
      otcWant(pair, [s]);
      if (s >= 60) return q;
    }
    if (s < 60) return fromTicks(recentTicks(symbol, (now - (count + 2) * s) * 1000), s, now).slice(-count);
    const interval = s === 3600 ? "1h" : s / 60 + "min";
    const res = await fetchOhlcFallback(symbol, interval, count);
    if (!res?.quality?.usable) return [];
    return [...dropFormingCandle(res.values, interval)].reverse().map((v: any) => ({
      t: Math.floor(
        Date.parse(/z$|[+-]\d\d:?\d\d$/i.test(v.datetime) ? v.datetime : v.datetime.replace(" ", "T") + "Z") /
          1000,
      ),
      o: +v.open,
      h: +v.high,
      l: +v.low,
      c: +v.close,
    }));
  };
  const task = request()
    .then((bars) => {
      const good = quality(bars, s, now) === "ready";
      cache.set(key, {
        bars,
        until: good ? (Math.floor(now / s) + 1) * s : now + (s < 60 || isOtc(pair) ? 1 : 4),
      });
      return bars;
    })
    .finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}
async function snapshot(pair: string, frames: number[]) {
  const now = clock();
  const data = new Map<number, Bar[]>();
  await Promise.all(
    frames.map(async (s) => data.set(s, contiguous((await loadFrame(pair, s, now)).slice(-90), s))),
  );
  return data;
}
function issues(data: Map<number, Bar[]>) {
  const now = clock();
  return [...data].flatMap(([s, b]) => {
    const state = quality(b, s, now);
    return state === "ready"
      ? []
      : [nameOf(s) + " " + { gap: "فجوة في الشموع", late: "شموع متأخرة", warming: "تجميع الشموع" }[state]];
  });
}
const side = (d: number) => (d > 0 ? ("HIGHER" as const) : d < 0 ? ("LOWER" as const) : ("NEUTRAL" as const));
async function technical(pair: string, sec: number) {
  if (!fresh(pair, sec)) return { problem: "السعر متأخر أو السوق مغلق" } as const;
  const data = await snapshot(pair, required(sec));
  const gaps = issues(data);
  if (gaps.length) return { problem: gaps.join(" · ") } as const;
  const tick = fresh(pair, sec);
  if (!tick) return { problem: "انقطع السعر أثناء القراءة" } as const;
  const result = evaluate(data, sec);
  if (Math.abs(tick.price - result.bar.c) > 0.65 * result.a) result.blockers.push("ابتعد السعر عن إغلاق التأكيد");
  if (result.blockers.length) result.dir = 0;
  return { data, result, tick } as const;
}

type Model = "claude" | "gemini";
const models: Model[] = ["claude", "gemini"];
export function parseVote(raw: string) {
  const json = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""));
  if (!["HIGHER", "LOWER", "NEUTRAL"].includes(json.direction)) throw Error("invalid direction");
  const n = json.candles;
  return {
    dir: json.direction === "HIGHER" ? 1 : json.direction === "LOWER" ? -1 : 0,
    candles: Number.isInteger(n) && n >= 1 && n <= 7 ? (n as number) : null,
    reason: typeof json.reason === "string" ? json.reason.slice(0, 140) : "",
  };
}
async function consult(m: Model, input: string, ms: number, choose: boolean) {
  try {
    const sys =
      "Independently assess the supplied price series. Abstain if uncertain or conflicting. Return only JSON with direction HIGHER, LOWER or NEUTRAL, reason in Arabic and candles " +
      (choose ? "integer 1 through 7." : "1.");
    const reply = await callProvider(m, sys, input, { nativeOnly: true, signal: AbortSignal.timeout(ms) });
    if (reply.provider !== m) throw Error("provider mismatch");
    return parseVote(reply.content);
  } catch {
    return null;
  }
}
export async function analyzeSignal(
  userId: number,
  pair: string,
  frame: BotFrame,
  durationBy: "ai" | "frame",
  useAI = true,
) {
  if (!Object.prototype.hasOwnProperty.call(BOT_PAIRS, pair) || !BOT_FRAMES[frame])
    throw Error("زوج أو فريم غير مدعوم");
  startLiveFeed();
  startQuotexFeed();
  const sec = BOT_FRAMES[frame],
    symbol = BOT_PAIRS[pair],
    dec = decimalsOf(pair);
  if (isOtc(pair) && otcLive() && !fresh(pair, sec)) await otcEnsure(pair, sec < 60 ? sec : 0, 0, 2000);
  const tech = await technical(pair, sec);
  if (!tech.result) throw Error("محايد · " + tech.problem);
  const { result: r, data, tick } = tech;
  const [lo, hi] = neighbors(sec),
    p = pressure(recentTicks(symbol, Date.now() - 10000));
  const dirText = (d: number) => (d > 0 ? "صاعد" : d < 0 ? "هابط" : "محايد");
  const readings: BotReading[] = [];
  const add = (key: string, label: string, value: string, lean: Dir = 0) =>
    readings.push({ key, label, value, lean });
  add("trend", "الاتجاه 13/21/34", dirText(r.trend), r.trend);
  add(
    "level",
    "المستويات",
    r.levels.length + " مناطق · " + r.levels.filter((z) => z.frames.length > 1).length + " مشتركة",
  );
  add("move", "الشمعة الأخيرة", r.body.toFixed(dec), sign(r.body));
  add("momentum", "ميل وتسارع EMA3", r.slope.toFixed(dec) + " / " + r.accel.toFixed(dec), sign(r.slope));
  add("session", "تحديثات آخر 10 ث", p.up + " ↑ " + p.down + " ↓ · " + p.rate + " في الثانية");
  add("ema", "المتوسطات السريعة", (r.widening ? "تباعد" : "تقارب") + " · " + r.crossed + " تقاطعات");
  add(
    "atLevel",
    "الارتكاز",
    r.near ? r.near.price.toFixed(dec) + " " + r.near.frames.map(nameOf).join(" / ") : "لا ارتكاز مشترك",
  );
  add("rsi", "RSI 2/3/5/7", r.osc.values.join(" / "), r.osc.exit);
  add("strategy", "المحرك", r.strategy || "لم يكتمل", r.frameDir);
  const blockers = [...r.blockers],
    choose = durationBy === "ai";
  const ai = useAI || choose,
    active = models.filter(hasNativeKey);
  let candles = 1;
  if (ai && !active.length) blockers.push("لا نموذج مفعّل");
  if (ai && r.dir && active.length) {
    const budget = Math.min(
      12000,
      Math.min(...required(sec).map((s) => (Math.floor(clock() / s) + 1) * s)) * 1000 - Date.now() - 150,
    );
    if (budget < 500) blockers.push("اقترب إغلاق شمعة جديدة");
    else {
      const input = JSON.stringify({
        symbol,
        frame,
        price: tick.price,
        pressure: p,
        levels: r.levels.slice(0, 5),
        closed: [...data].sort(([a], [b]) => a - b).map(([s, b]) => ({ sec: s, bars: b.slice(-18) })),
      });
      const replies = await Promise.all(active.map((m) => consult(m, input, budget, choose)));
      replies.forEach((v, i) => {
        const m = active[i];
        add("m_" + m, m, v ? dirText(v.dir) + " · " + v.reason : "رد غير متاح", sign(v?.dir ?? 0));
        if (v?.dir !== r.dir) blockers.push(m + (v ? " لم يؤكد" : " لم يرد"));
      });
      if (choose) {
        const n = replies[0]?.candles;
        if (!n || !replies.every((x) => x?.candles === n)) blockers.push("مدة غير صالحة أو مختلفة");
        else candles = n;
      }
    }
  } else if (ai) add("m_agree", "النماذج", "لم تُستدعَ قبل اكتمال الشروط الفنية");
  const entry = fresh(pair, sec);
  if (!entry || entry.source !== tick.source || Math.abs(entry.price - r.bar.c) > 0.65 * r.a)
    blockers.push("تغيّر السعر أو مصدره");
  if (issues(data).length) blockers.push("تغيّرت الشموع أثناء التحليل");
  const signal = blockers.length ? ("NEUTRAL" as const) : side(r.dir);
  const neutral = signal === "NEUTRAL",
    entryAt = Date.now(),
    durationSec = sec * candles;
  const base = {
    pair,
    frame,
    frameSec: sec,
    durationSec,
    entry: entry?.price ?? tick.price,
    entryAt,
    expiryAt: neutral ? entryAt : entryAt + durationSec * 1000,
    source: tick.source,
    provider: ai ? active.join("+") : "technical",
    confidence: 0,
    readings,
    durationBy,
    reason: neutral ? blockers.join(" · ") : r.strategy + " · تأكيد الفريمات المتاحة",
    status: "open" as const,
    approx: false,
    exitPrice: null,
  };
  const id = signal === "NEUTRAL" ? 0 : await insertTrade(userId, { ...base, direction: signal });
  return {
    trade: { ...base, id, direction: signal },
    pairLabel: symbol,
    frameLabel: frame,
    decimals: dec,
    price: base.entry,
    signal,
    neutral,
    spark: data
      .get(sec)!
      .slice(-40)
      .map((b) => b.c),
    levels: r.levels.slice(0, 8),
    routes: r.routes,
    pressure: p,
    osc: r.osc,
    consensus: {
      frameDir: r.frameDir,
      lowerFrame: lo ? nameOf(lo) : null,
      higherFrame: nameOf(hi),
      lowerDir: r.lower,
      higherDir: r.higher,
    },
  };
}

/** One journaled signal (no settlement). */
export async function getSignalTrade(userId: number, id: number): Promise<BotTrade | null> {
  return getTrade(userId, id);
}
export async function scanOpportunities(frame: BotFrame, market: MarketFilter = "all") {
  startLiveFeed();
  startQuotexFeed();
  const s = BOT_FRAMES[frame];
  if (!s) throw Error("فريم غير مدعوم");
  const pairs = Object.keys(BOT_PAIRS).filter((x) => acceptsMarket(x, market));
  const stats = { available: 0, checked: 0, waiting: 0, stale: 0, errors: 0, closed: 0, unknown: 0 };
  const rows = await Promise.all(
    pairs.map(async (pair) => {
      if (!pairOpen(pair)) {
        const health = isOtc(pair) ? otcHealth(pair) : "closed";
        if (health === "stale") stats.stale++;
        else if (health === "warming") stats.waiting++;
        else if (health === "closed") stats.closed++;
        else stats.unknown++;
        return null;
      }
      stats.available++;
      if (!fresh(pair, s)) {
        stats.stale++;
        return null;
      }
      try {
        const run = await technical(pair, s);
        if (!run.result) {
          stats.waiting++;
          return null;
        }
        stats.checked++;
        if (!run.result.dir) return null;
        return {
          pair,
          label: BOT_PAIRS[pair],
          direction: side(run.result.dir),
          price: run.tick.price,
          decimals: decimalsOf(pair),
          barTime: run.result.bar.t,
          strategy: run.result.strategy,
          until: Math.min(
            Date.now() + 5000,
            Math.min(...required(s).map((n) => (Math.floor(clock() / n) + 1) * n)) * 1000,
          ),
        };
      } catch {
        stats.errors++;
        return null;
      }
    }),
  );
  return {
    frame,
    market,
    stats,
    at: Date.now(),
    bridge: otcLive(),
    fxClosed: !isFxMarketOpen(),
    rows: rows.filter((x) => !!x && x.until > Date.now() && fresh(x.pair, s)),
  };
}

export const SUPER_MIN_FRAMES = 5,
  SUPER_MIN_FUSION = 3;
const SUPER_OWNER = 0;
export interface SuperSignal {
  tradeId: number;
  pair: string;
  label: string;
  direction: "HIGHER" | "LOWER";
  frames: { frame: string; score: number }[];
  agree: number;
  total: number;
  entryFrame: string;
  strongest: number;
  entry: number;
  at: number;
  expiryAt: number;
  decimals: number;
  confNet: number;
  confluence: string;
}
type SuperSink = (msg: { signal: SuperSignal; text: string }) => Promise<unknown>;
let superSink: SuperSink | null = null;
export function setSuperSink(fn: SuperSink | null) {
  superSink = fn;
  if (fn) void initDelivery().catch(() => console.warn("[SUPER] delivery unavailable"));
}
function superTelegramText(s: SuperSignal): string {
  const dir = s.direction === "HIGHER" ? "🟢 صاعد (HIGHER)" : "🔴 هابط (LOWER)";
  const frames = s.frames
    .map((f) => `${FRAME_LABEL_AR[f.frame] ?? f.frame} ${f.score > 0 ? "+" : ""}${f.score}`)
    .join(" · ");
  const t = new Date(s.at).toLocaleTimeString("en-GB", { timeZone: "UTC", hour12: false });
  return [
    `🚀 <b>SUPER SIGNAL</b>`,
    `<b>${s.label}</b> — ${dir}`,
    `فريم الدخول: <b>${FRAME_LABEL_AR[s.entryFrame] ?? s.entryFrame}</b> · للمتابعة التجريبية · مدة شمعة واحدة`,
    `توافق: <b>${s.agree}/${s.total}</b> فريمات · أصوات فريم الدخول <b>${s.strongest}/4</b> · صافي التأكيد ${s.confNet > 0 ? "+" : ""}${s.confNet}/4`,
    s.confluence ? `تأكيد إضافي: ${s.confluence}` : "",
    `السعر: <code>${s.entry.toFixed(s.decimals)}</code> · ${t} UTC · ينتهي ${new Date(s.expiryAt).toISOString().slice(11, 19)} UTC`,
    `الفريمات: ${frames}`,
  ]
    .filter(Boolean)
    .join("\n");
}
const FRAME_LABEL_AR: Record<string, string> = {
  "5s": "5ث",
  "10s": "10ث",
  "15s": "15ث",
  "30s": "30ث",
  "1m": "1د",
  "2m": "2د",
  "3m": "3د",
  "5m": "5د",
  "15m": "15د",
};
const superRecent: SuperSignal[] = [];
const superCooldown = new Map<string, number>();
const superState = { lastRun: 0, viewersAt: 0, scannedPairs: 0, readyPairs: 0, errors: 0 };
const busy = new Set<string>(),
  ready = new Set<string>();
const calculated = new Map<string, { t: number; value: Parameters<typeof selectSuper>[0][number] }>();
async function superScanPair(pair: string) {
  const data = await snapshot(pair, basket);
  if (issues(data).length) {
    ready.delete(pair);
    return;
  }
  ready.add(pair);
  const frames = basket.map((sec) => {
    const b = data.get(sec)!,
      key = pair + "|" + sec,
      t = b[b.length - 1].t;
    const cached = calculated.get(key);
    if (cached?.t === t) return cached.value;
    const value = {
      sec,
      flat: quiet(b),
      votes: fusionEngines(b, sec)
        .votes.filter((x) => x.key !== "f_stoch")
        .map((x) => x.vote),
      confirms: confluenceEngines(b, sec).signals.map((x) => x.vote),
    };
    calculated.set(key, { t, value });
    return value;
  });
  const result = selectSuper(frames);
  if (!result) return;
  const { sec, dir, count, agree, list } = result,
    entryFrame = nameOf(sec),
    b = data.get(sec)!;
  const tick = fresh(pair, sec),
    closing = (b[b.length - 1].t + sec) * 1000;
  const now = Date.now(),
    expires = closing + sec * 1000;
  if (!tick || now - closing > Math.min(4000, sec * 500)) return;
  const direction = dir > 0 ? ("HIGHER" as const) : ("LOWER" as const);
  const cf = confluenceEngines(b, sec);
  const confluence = cf.signals
    .filter((x) => x.vote === dir)
    .map((x) => x.label)
    .join("، ");
  const valid = () => {
    const quote = fresh(pair, sec);
    return !!quote && quote.source === tick.source && Date.now() < expires && !issues(data).length;
  };
  if (!valid()) return;
  const tradeId = await insertTrade(SUPER_OWNER, {
    pair,
    frame: entryFrame,
    frameSec: sec,
    durationSec: sec,
    direction,
    confidence: 0,
    entry: tick.price,
    entryAt: now,
    expiryAt: expires,
    exitPrice: null,
    status: "open",
    approx: false,
    source: tick.source,
    provider: "super",
    reason: agree + "/8 · " + count + "/4 · " + confluence,
    readings: list.map((x) => ({
      key: x.sec + "s",
      label: nameOf(x.sec),
      lean: sign(x.score),
      value: String(x.score),
    })),
    durationBy: "frame",
  });
  const signal: SuperSignal = {
    tradeId,
    pair,
    label: BOT_PAIRS[pair],
    direction,
    frames: list.map((x) => ({ frame: nameOf(x.sec), score: x.score })),
    agree,
    total: basket.length,
    entryFrame,
    strongest: count,
    entry: tick.price,
    at: now,
    expiryAt: expires,
    decimals: decimalsOf(pair),
    confNet: cf.net,
    confluence,
  };
  superCooldown.set(pair, expires);
  if (!valid()) return;
  superRecent.unshift(signal);
  superRecent.splice(60);
  const sink = superSink;
  if (sink)
    await deliver([pair, entryFrame, closing].join("|"), pair, closing, expires, valid, () =>
      sink({ signal, text: superTelegramText(signal) }),
    );
}
let lastBucket = -1;
function scanSuper() {
  if (!superSink && Date.now() - superState.viewersAt > 600000) return;
  startLiveFeed();
  startQuotexFeed();
  const bucket = Math.floor(Date.now() / 5000);
  if (lastBucket === bucket) return;
  lastBucket = bucket;
  const pairs = Object.keys(BOT_PAIRS).filter((pair) => fresh(pair, 15));
  for (const p of ready) if (!pairs.includes(p)) ready.delete(p);
  superState.scannedPairs = pairs.length;
  superState.readyPairs = ready.size;
  for (const pair of pairs) {
    if (busy.has(pair) || (superCooldown.get(pair) ?? 0) > Date.now()) continue;
    busy.add(pair);
    void superScanPair(pair)
      .then(() => {
        superState.lastRun = Date.now();
      })
      .catch(() => {
        superState.errors++;
        ready.delete(pair);
      })
      .finally(() => {
        busy.delete(pair);
        superState.readyPairs = ready.size;
      });
  }
}
// Leave one second for the bridge's batch. No busy pair holds up another.
setInterval(() => {
  if (Date.now() % 5000 >= 1100) scanSuper();
}, 250).unref?.();
export async function superSignals(market: MarketFilter = "all") {
  superState.viewersAt = Date.now();
  if (Date.now() % 5000 >= 1100) scanSuper();
  const signals = superRecent
    .filter((s) => acceptsMarket(s.pair, market))
    .slice(0, 25)
    .map((s) => ({ ...s, expired: Date.now() >= s.expiryAt || !fresh(s.pair, BOT_FRAMES[s.entryFrame]) }));
  const filtered = Object.keys(BOT_PAIRS).filter((p) => acceptsMarket(p, market) && fresh(p, 15));
  return {
    signals,
    market,
    telegram: !!superSink,
    delivery: { ...telegramState },
    state: {
      ...superState,
      scannedPairs: filtered.length,
      readyPairs: filtered.filter((p) => ready.has(p)).length,
    },
    frames: SUPER_FRAMES,
  };
}
