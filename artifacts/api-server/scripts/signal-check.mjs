// Node 24. No network, keys, real trades or messaging. Real bridge parser, engine, journal, scanner and delivery.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import * as engine from "../src/hayo/signal-engine.ts";
process.env.HAYO_QUOTEX_FEED = "off";
delete process.env.QUOTEX_SSID;
const T = Date.UTC(2026, 1, 10, 12) / 1000;
let now = T * 1000 + 1200;
Date.now = () => now;
const quotes = new Map();
let calls = 0,
  mode = "ok",
  fx = true;
function bars(s, n = 300) {
  return Array.from({ length: n }, (_, i) => {
    const t = T - (n - i) * s;
    if (i === n - 1) return { t, o: 99.4, c: 100.8, h: 100.82, l: 99.39 };
    if (i === n - 2) return { t, o: 100, c: 99.4, h: 100.1, l: 98 };
    return { t, o: 100, c: i % 2 ? 100.25 : 99.75, l: 99.6, h: 100.4 };
  });
}
const ticks = Array.from({ length: 3000 }, (_, i) => ({ at: (T - 3000 + i) * 1000, bid: 100 + Math.sin(i / 12) }));
globalThis.fixture = {
  fx: () => fx,
  ingest: (sym, price, at, source) => quotes.set(sym, { price, at, source }),
  tick: (sym, max) => {
    const q = quotes.get(sym);
    return q && now - q.at <= max ? q : null;
  },
  recent: (sym, since) => (sym.endsWith(" OTC") ? [] : ticks.filter((x) => x.at >= since)),
  provider: async (m, sys, input, opts) => {
    calls++;
    assert.equal(opts.nativeOnly, true);
    assert(!JSON.parse(input).direction);
    if (mode === "timeout") throw Error("timeout");
    if (mode === "late") now += 5500;
    return {
      provider: m,
      content: JSON.stringify({
        direction: mode === "disagree" && m === "gemini" ? "LOWER" : "HIGHER",
        candles: mode === "bad" ? 0 : 2,
      }),
    };
  },
  history: async (sym, it, n) => ({
    quality: { usable: true },
    values: bars(it === "1h" ? 3600 : parseInt(it) * 60, n)
      .reverse()
      .map((v) => ({
        datetime: new Date(v.t * 1000).toISOString(),
        open: v.o,
        close: v.c,
        high: v.h,
        low: v.l,
      })),
  }),
};
const mocks = new Map(
  Object.entries({
    "@workspace/db": "export const db=null",
    "drizzle-orm": "export const sql=null",
    "./market-data":
      "export const isFxMarketOpen=fixture.fx,dropFormingCandle=x=>x,fetchOhlcFallback=fixture.history",
    "./providers": "export const callProvider=fixture.provider,hasNativeKey=()=>true",
    "./live-feed":
      "export const startLiveFeed=()=>{},ingestTick=fixture.ingest,liveTick=fixture.tick,recentTicks=fixture.recent",
  }),
);
registerHooks({
  resolve(spec, ctx, next) {
    if (mocks.has(spec))
      return { url: "data:text/javascript," + encodeURIComponent(mocks.get(spec)), shortCircuit: true };
    if (spec === "./signal-engine" || spec === "./quotex-feed" || spec === "./signal-delivery") spec += ".ts";
    return next(spec, ctx);
  },
});
const bot = await import("../src/hayo/signal-bot.ts");
const q = await import("../src/hayo/quotex-feed.ts");
const telegram = await import("../src/hayo/signal-delivery.ts");
const script = await import("../src/hayo/otc-bridge-script.ts");
for (const fn of [script.userScript, script.bridgeScript])
  new Function(fn("https://example.invalid", "test", ["EURUSD_otc"]));
const list = Object.entries(q.OTC_PAIRS);
assert(list.length > 10);
assert.equal(q.registerOtcAsset("NOTREAL_otc"), null);
for (const [id, sym] of Object.entries(bot.BOT_PAIRS))
  if (!bot.isOtc(id)) fixture.ingest(sym, 100.8, now, "fixture");
for (const [id, { asset }] of list) {
  q.bridgeIngest({ ticks: [[asset, T + 1, 100.8]] });
  assert(!q.otcAssetOpen(id));
  q.bridgeIngest({ instruments: [[asset, true]] });
  assert(q.otcAssetOpen(id));
  for (const s of [5, 10, 15, 30, 60, 300, 900, 3600]) {
    const data = bars(s).map((b) => [b.t, b.o, b.c, b.h, b.l]);
    data.push([T, 1, 1, 1, 1]);
    assert.equal(q.bridgeIngest({ candles: { asset, period: s, data } }).candles, 300);
  }
}
const pairs = Object.keys(bot.BOT_PAIRS),
  frames = Object.keys(bot.BOT_FRAMES);
let count = 0;
for (const frame of frames) {
  const scan = await bot.scanOpportunities(frame);
  assert.equal(scan.stats.checked, pairs.length, JSON.stringify({ frame, ...scan.stats }));
  for (const id of pairs) {
    const a = await bot.analyzeSignal(31, id, frame, "frame", false);
    assert.equal(a.signal, scan.rows.find((x) => x.pair === id)?.direction ?? "NEUTRAL", id + frame);
    assert.equal(a.trade.source.startsWith("quotex"), bot.isOtc(id));
    count++;
  }
}
assert.equal(calls, 0);
const [id, { asset, symbol }] = list[0];
const manual = (duration = "frame", useAI = true) => bot.analyzeSignal(31, id, "5s", duration, useAI);
const positive = await manual("frame", false);
assert.equal(positive.signal, "HIGHER", JSON.stringify([positive.trade.reason, positive.routes]));
assert.equal((await bot.getSignalTrade(31, positive.trade.id)).pair, id);
assert.equal(await bot.getSignalTrade(32, positive.trade.id), null);
assert.equal((await manual("ai")).trade.durationSec, 10);
assert.equal(calls, 2);
for (mode of ["disagree", "timeout", "bad", "late"]) {
  const a = await manual("ai");
  assert(a.neutral, mode);
  assert.equal(a.trade.id, 0);
  now = T * 1000 + 1200;
}
assert.throws(() => bot.parseVote('{"direction":"BUY"}'));
assert.equal(bot.parseVote('{"direction":"HIGHER","candles":8}').candles, null);
const original = quotes.get(symbol);
quotes.set(symbol, { ...original, source: "live-fx" });
assert(!(await bot.scanOpportunities("5s", "otc")).rows.some((x) => x.pair === id));
quotes.set(symbol, original);
q.bridgeIngest({ instruments: [[asset, false]], ticks: [[asset, T + 1, 100]] });
assert(!bot.pairOpen(id));
assert.equal((await bot.scanOpportunities("5s", "otc")).stats.closed, 1);
fx = false;
assert(!bot.pairOpen("EURUSD"));
assert(bot.pairOpen("BTCUSD"));
assert(bot.pairOpen("ETHUSD"));
assert.equal((await bot.scanOpportunities("5s", "live")).stats.available, 2);
now += 6000;
assert.equal(q.otcHealth(list[1][0]), "stale");
now += 151000;
assert.equal(q.otcHealth(list[1][0]), "unknown");
const damaged = bars(5, 90);
damaged[40].h = 0;
assert.equal(engine.quality(damaged, 5, T), "gap");
assert.equal(engine.contiguous(damaged, 5).length, 49);
assert.equal(engine.quality(bars(5), 5, T + 5), "late");
assert.equal(engine.rollup(bars(60), 60, 180, T).length, 100);
assert.equal(engine.fromTicks([{ at: T * 1000, bid: 100 }], 5, T + 1).length, 0);
assert.deepEqual(engine.neighbors(60), [30, 120]);
const data = new Map(engine.required(60).map((s) => [s, bars(s)]));
assert.equal(engine.evaluate(data, 60).dir, 1);
for (const s of [30, 120]) {
  data.set(
    s,
    bars(s).map(({ t, h, l, o, c }) => ({ t, h: 200 - l, l: 200 - h, o: 200 - o, c: 200 - c })),
  );
  assert.equal(engine.evaluate(data, 60).dir, 0);
  data.set(s, bars(s));
}
const ff = engine.basket.map((sec, i) => ({
  sec,
  flat: false,
  votes: i < 5 ? [1, 1, 1, -1] : [-1, -1, 0, 0],
  confirms: [0, 0, 0, 0],
}));
assert.equal(engine.selectSuper(ff).sec, 5);
assert.equal(engine.selectSuper(ff, true), null);
ff[0].confirms[0] = -1;
assert.equal(engine.selectSuper(ff).sec, 15);
ff[1].confirms = [1, 1, 1, 0];
assert.equal(engine.selectSuper(ff, true).sec, 15);
ff[1].flat = true;
assert.equal(engine.selectSuper(ff), null);
assert.equal(engine.selectSuper(ff.slice(1)), null);
let sent = 0;
await telegram.setTelegramMarket("otc");
const testSend = (key, pair, until = now + 1000) =>
  telegram.deliver(
    key,
    pair,
    now,
    until,
    () => true,
    async () => {
      if (++sent === 1) throw { response: { statusCode: 429, body: { parameters: { retry_after: 0 } } } };
    },
  );
await testSend("one", "EURUSD");
await testSend("two", id, now);
assert.equal(sent, 0);
await Promise.all([testSend("one", id), testSend("one", id)]);
assert.equal(sent, 2);
let failed = 0;
await telegram.deliver(
  "ambiguous",
  id,
  now,
  now + 1000,
  () => true,
  async () => {
    failed++;
    throw Error("timeout");
  },
);
assert.equal(failed, 1);
// New session, aligned simultaneous downward break. Only the selected OTC instrument has a live tick.
now = T * 1000 + 3601200;
const epoch = T + 3600;
q.bridgeIngest({ ticks: [[asset, epoch + 1, 90]], instruments: [[asset, true]] });
for (const s of [5, 15, 30, 60, 300, 900]) {
  const data = Array.from({ length: 300 }, (_, i) => [
    epoch - (300 - i) * s,
    100,
    i === 299 ? 90 : 100,
    100.1,
    i === 299 ? 90 : 99.9,
  ]);
  q.bridgeIngest({ candles: { asset, period: s, data } });
}
const out = [];
bot.setSuperSink(async (msg) => {
  out.push(msg);
});
await bot.superSignals("otc");
await new Promise((r) => setImmediate(r));
const feed = await bot.superSignals("otc");
assert.equal(feed.state.errors, 0);
assert.equal(out.length, 1, JSON.stringify(feed.state));
assert.equal(feed.signals[0].direction, "HIGHER");
assert.equal(feed.signals[0].pair, id);
assert.equal((await bot.superSignals("live")).signals.length, 0);
assert.equal((await bot.getSignalTrade(0, feed.signals[0].tradeId)).provider, "super");
assert.match(out[0].text, /UTC/);
now += 5000;
assert((await bot.superSignals("otc")).signals[0].expired);
bot.setSuperSink(null);
console.log("PASS", {
  pairs: pairs.length,
  otc: list.length,
  frames: frames.length,
  comparisons: count,
  aiCalls: calls,
});
process.exit(0);
