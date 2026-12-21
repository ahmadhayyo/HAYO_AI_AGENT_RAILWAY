/**
 * Live price feed — one persistent stream instead of polling.
 *
 * Polling a candle feed for the "live" price had two flaws: the price was the
 * close of the newest 1-minute bar (up to a minute old), and polling every few
 * seconds for 18 pairs made the free feed throttle. This module keeps ONE
 * connection open and holds the latest tick of every instrument in memory:
 *
 *  • FX, metals, US30, WTI — OANDA v20 pricing stream (free fxTrade Practice /
 *    demo account; set OANDA_API_TOKEN + OANDA_ACCOUNT_ID, OANDA_ENV=practice).
 *    Up to 4 prices a second per instrument, heartbeat every 5 s.
 *  • FX + gold + silver, no account needed — Deriv public market-data WebSocket
 *    (a binary-options broker; ticks are public, the server connects from its
 *    own region so the owner's country does not matter). Also serves candles
 *    (ticks_history) so the throttled free candle feed is barely used.
 *  • BTC, ETH — Binance public ticker (keyless), one request for both every 2 s.
 *
 * Priority when several deliver the same symbol: OANDA > Deriv > polling.
 *
 * Prices are BID, like the MT4 chart (and the bid-side Dukascopy candles).
 * From the ticks it also builds the forming candle (real open / high / low),
 * so the indicator engines read the same bar the chart shows.
 *
 * Symbols use the TwelveData convention ("EUR/USD", "XAU/USD", "DJIA", "CL").
 */

import WebSocket from "ws";

export interface LiveTick { price: number; bid: number; ask: number; at: number; source: string }
interface MinuteBar { start: number; open: number; high: number; low: number; close: number }

const OANDA_STREAM_INSTRUMENT: Record<string, string> = {
  "EUR/USD": "EUR_USD", "USD/JPY": "USD_JPY", "GBP/USD": "GBP_USD", "GBP/JPY": "GBP_JPY",
  "USD/CHF": "USD_CHF", "AUD/USD": "AUD_USD", "NZD/USD": "NZD_USD", "USD/CAD": "USD_CAD",
  "EUR/GBP": "EUR_GBP", "EUR/JPY": "EUR_JPY", "EUR/CHF": "EUR_CHF", "AUD/CAD": "AUD_CAD",
  "XAU/USD": "XAU_USD", "XAG/USD": "XAG_USD", "DJIA": "US30_USD", "CL": "WTICO_USD",
};
const SYMBOL_OF_OANDA: Record<string, string> = Object.fromEntries(Object.entries(OANDA_STREAM_INSTRUMENT).map(([k, v]) => [v, k]));
const BINANCE_LIVE: Record<string, string> = { "BTC/USD": "BTCUSDT", "ETH/USD": "ETHUSDT" };
const DERIV_SYMBOL: Record<string, string> = {
  "EUR/USD": "frxEURUSD", "USD/JPY": "frxUSDJPY", "GBP/USD": "frxGBPUSD", "GBP/JPY": "frxGBPJPY",
  "USD/CHF": "frxUSDCHF", "AUD/USD": "frxAUDUSD", "NZD/USD": "frxNZDUSD", "USD/CAD": "frxUSDCAD",
  "EUR/GBP": "frxEURGBP", "EUR/JPY": "frxEURJPY", "EUR/CHF": "frxEURCHF", "AUD/CAD": "frxAUDCAD",
  "XAU/USD": "frxXAUUSD", "XAG/USD": "frxXAGUSD",
};
const SYMBOL_OF_DERIV: Record<string, string> = Object.fromEntries(Object.entries(DERIV_SYMBOL).map(([k, v]) => [v, k]));
const PRIORITY: Record<string, number> = { "oanda-stream": 3, "deriv-stream": 2, "binance-live": 2, "yahoo-stream": 1 };

const FRESH_MS = 15_000;          // a tick older than this is not "live"
const MINUTES_KEPT = 1500;        // > 1 day of 1-minute bars per instrument

const ticks = new Map<string, LiveTick>();
const TICK_HISTORY_MS = 40 * 60_000;              // ~40 min of raw ticks per instrument
const tickHist = new Map<string, { at: number; bid: number }[]>();   // oldest-first, gap-free

/** Raw ticks (bid) since `sinceMs`, oldest-first; [] when the stream has no gap-free history. */
export function recentTicks(symbol: string, sinceMs: number): { at: number; bid: number }[] {
  const h = tickHist.get(symbol);
  if (!h || !h.length) return [];
  let lo = 0, hi = h.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (h[m].at < sinceMs) lo = m + 1; else hi = m; }
  return h.slice(lo);
}

/** The last tick at or before `atMs` (used to settle a binary trade at its exact expiry). */
export function tickAt(symbol: string, atMs: number): { at: number; bid: number } | null {
  const h = tickHist.get(symbol);
  if (!h || !h.length || h[0].at > atMs) return null;
  let lo = 0, hi = h.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (h[m].at <= atMs) lo = m; else hi = m - 1; }
  return h[lo];
}
const minutes = new Map<string, MinuteBar[]>();   // oldest-first
// Since when each instrument has been covered WITHOUT a gap (a bar built from
// ticks is only trusted when the stream saw its whole life).
const coveredSince = new Map<string, number>();
const state = { oanda: "off" as string, deriv: "off" as string, binance: "off" as string, yahoo: "off" as string, oandaSince: 0, derivSince: 0, binanceSince: 0, yahooSince: 0, lastError: "" };

function onTick(symbol: string, bid: number, ask: number, at: number, source: string): void {
  if (!(bid > 0) || !(ask > 0) || !isFinite(at)) return;
  const prev = ticks.get(symbol);
  if (prev && at < prev.at) return;
  // A lower-priority source never overrides a higher one that is still live.
  if (prev && prev.source !== source && (PRIORITY[prev.source] ?? 0) > (PRIORITY[source] ?? 0) && Date.now() - prev.at < FRESH_MS) return;
  if (!prev || at - prev.at > 30_000) coveredSince.set(symbol, at);   // first tick or a gap
  ticks.set(symbol, { price: bid, bid, ask, at, source });
  // Rolling tick history (seconds-candles + exact binary settlement). Gaps reset it.
  let hist = tickHist.get(symbol);
  if (!hist || (prev && prev.source!==source) || (hist.length && at - hist[hist.length - 1].at > 30_000)) { hist = []; tickHist.set(symbol, hist); }
  if (!hist.length || at >= hist[hist.length - 1].at) hist.push({ at, bid });
  const cut = at - TICK_HISTORY_MS;
  if (hist.length > 64 && hist[0].at < cut) { let k = 0; while (k < hist.length && hist[k].at < cut) k++; hist.splice(0, k); }
  const start = Math.floor(at / 60_000) * 60_000;
  let bars = minutes.get(symbol);
  if (!bars) { bars = []; minutes.set(symbol, bars); }
  const last = bars[bars.length - 1];
  if (last && last.start === start) {
    if (bid > last.high) last.high = bid;
    if (bid < last.low) last.low = bid;
    last.close = bid;
  } else if (!last || start > last.start) {
    bars.push({ start, open: bid, high: bid, low: bid, close: bid });
    if (bars.length > MINUTES_KEPT) bars.splice(0, bars.length - MINUTES_KEPT);
  }
}

/** Feed a tick from an external connector (e.g. the Quotex OTC feed) into the shared tick store. */
export function ingestTick(symbol: string, price: number, at: number, source: string): void {
  onTick(symbol, price, price, at, source);
}

/** Latest live tick (bid), or null when the stream has nothing fresh. */
export function liveTick(symbol: string, maxAgeMs = FRESH_MS): LiveTick | null {
  const t = ticks.get(symbol);
  return t && Date.now() - t.at <= maxAgeMs ? t : null;
}

/**
 * The candle [startMs, startMs + tfMs) built from ticks — only when the stream
 * covered it from its first second without a gap and has a fresh tick now.
 */
export function liveBar(symbol: string, startMs: number, tfMs: number): { open: number; high: number; low: number; close: number } | null {
  const t = liveTick(symbol);
  const since = coveredSince.get(symbol);
  if (!t || since === undefined || since > startMs) return null;
  const bars = (minutes.get(symbol) || []).filter(b => b.start >= startMs && b.start < startMs + tfMs);
  if (!bars.length) return null;
  return {
    open: bars[0].open,
    high: Math.max(...bars.map(b => b.high)),
    low: Math.min(...bars.map(b => b.low)),
    close: t.price,
  };
}

/** True while at least one stream is delivering (used to pick the dot-scan pace). */
export function liveFeedActive(): boolean {
  return state.oanda === "streaming" || state.deriv === "streaming" || state.binance === "streaming";
}

export function liveFeedStatus(): { oanda: string; deriv: string; binance: string; oandaSince: number; derivSince: number; binanceSince: number; lastError: string; instruments: { symbol: string; ageMs: number; source: string }[] } {
  const now = Date.now();
  return { ...state, instruments: [...ticks.entries()].map(([symbol, t]) => ({ symbol, ageMs: now - t.at, source: t.source })) };
}

// ─── OANDA v20 pricing stream ─────────────────────────────────────────
async function runOandaStream(): Promise<void> {
  const token = process.env.OANDA_API_TOKEN || process.env.OANDA_TOKEN;
  const acct = process.env.OANDA_ACCOUNT_ID;
  if (!token || !acct) { state.oanda = "not-configured"; return; }
  const live = (process.env.OANDA_ENV || "practice").toLowerCase() === "live";
  const host = live ? "https://stream-fxtrade.oanda.com" : "https://stream-fxpractice.oanda.com";
  const url = `${host}/v3/accounts/${encodeURIComponent(acct)}/pricing/stream?instruments=${Object.values(OANDA_STREAM_INSTRUMENT).join(",")}`;
  let backoff = 2_000;
  for (;;) {
    const ctrl = new AbortController();
    let lastData = Date.now();
    const watchdog = setInterval(() => { if (Date.now() - lastData > 20_000) ctrl.abort(); }, 5_000);  // heartbeats stopped
    try {
      state.oanda = "connecting";
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "Accept-Datetime-Format": "UNIX" }, signal: ctrl.signal });
      if (res.status === 401 || res.status === 403) {
        state.oanda = "unauthorized"; state.lastError = `OANDA ${res.status}: check OANDA_API_TOKEN / OANDA_ACCOUNT_ID / OANDA_ENV`;
        console.error(`[LiveFeed] ${state.lastError}`);
        clearInterval(watchdog);
        await new Promise(r => setTimeout(r, 10 * 60_000));     // don't hammer with a bad token
        continue;
      }
      if (!res.ok || !res.body) throw new Error(`OANDA stream HTTP ${res.status}`);
      state.oanda = "streaming"; state.oandaSince = Date.now(); backoff = 2_000;
      console.log(`[LiveFeed] OANDA stream connected (${live ? "live" : "practice"}) — ${Object.keys(OANDA_STREAM_INSTRUMENT).length} instruments`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        lastData = Date.now();
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          let m: any; try { m = JSON.parse(line); } catch { continue; }
          if (m.type !== "PRICE") continue;
          const sym = SYMBOL_OF_OANDA[m.instrument];
          const bid = parseFloat(m.bids?.[0]?.price), ask = parseFloat(m.asks?.[0]?.price);
          // UNIX datetime format: "1764554400.123456789" (seconds)
          const at = m.time ? Math.round(parseFloat(m.time) * 1000) : Date.now();
          if (sym && m.tradeable !== false) onTick(sym, bid, ask, isFinite(at) ? at : Date.now(), "oanda-stream");
        }
      }
      throw new Error("OANDA stream ended");
    } catch (e: any) {
      state.oanda = "reconnecting"; state.lastError = String(e?.message || e);
      console.warn(`[LiveFeed] OANDA stream: ${state.lastError} — reconnect in ${Math.round(backoff / 1000)}s`);
    } finally { clearInterval(watchdog); }
    await new Promise(r => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 60_000);
  }
}

// ─── Deriv public WebSocket (ticks + candles, no account) ─────────────
let derivWs: WebSocket | null = null;
// Candle requests are sent one at a time and matched by msg_type — no req_id
// in the body (the new API rejects fields it does not know).
let derivCandleWaiter: ((m: any) => void) | null = null;
let derivCandleChain: Promise<unknown> = Promise.resolve();
const derivErrLogged = new Set<string>();
// Deriv's public market-data endpoints. The legacy v3 hosts (ws.derivws.com …)
// now answer every handshake with HTTP 520; the new API's public socket speaks
// the same JSON (ticks / ticks_history / ping). app_id goes in the query only —
// the new API rejects it in request bodies. On failure the next one is tried.
let derivHostIdx = 0;
function derivUrl(): string {
  if (process.env.DERIV_WS_URL) return process.env.DERIV_WS_URL;
  const appId = process.env.DERIV_APP_ID || "1089";
  const urls = [
    `wss://api.derivws.com/trading/v1/options/ws/public?app_id=${appId}`,
    `wss://api.derivws.com/trading/v1/options/ws/public`,
    `wss://ws.derivws.com/websockets/v3?app_id=${appId}`,
  ];
  return urls[derivHostIdx % urls.length];
}
let derivFailLoggedAt = 0;
function logDerivFailure(msg: string): void {
  // Visible, but at most once a minute while it keeps failing.
  if (Date.now() - derivFailLoggedAt < 60_000) return;
  derivFailLoggedAt = Date.now();
  console.warn(`[LiveFeed] Deriv ${msg}`);
}
function derivSend(msg: Record<string, unknown>): boolean {
  if (!derivWs || derivWs.readyState !== WebSocket.OPEN) return false;
  try { derivWs.send(JSON.stringify(msg)); return true; } catch { return false; }
}
function derivSubscribeAll(onlyStale: boolean): void {
  for (const [sym, d] of Object.entries(DERIV_SYMBOL)) {
    if (onlyStale && liveTick(sym, 60_000)) continue;
    derivSend({ ticks: d, subscribe: 1 });
  }
}
async function runDeriv(): Promise<void> {
  let backoff = 2_000;
  for (;;) {
    await new Promise<void>(done => {
      let lastMsg = Date.now();
      let ws: WebSocket;
      const url = derivUrl();
      let opened = false;
      try {
        ws = new WebSocket(url, { handshakeTimeout: 10_000 });
      } catch (e: any) { state.lastError = String(e?.message || e); logDerivFailure(`connect error (${url.split("?")[0]}): ${state.lastError}`); derivHostIdx++; done(); return; }
      derivWs = ws;
      state.deriv = "connecting";
      const ping = setInterval(() => derivSend({ ping: 1 }), 25_000);
      // Re-subscribe instruments without fresh ticks (a market that was closed —
      // weekend, daily break — refuses the subscription; ask again later).
      const resub = setInterval(() => derivSubscribeAll(true), 5 * 60_000);
      const watchdog = setInterval(() => { if (Date.now() - lastMsg > 70_000) { try { ws.terminate(); } catch { /* */ } } }, 10_000);
      const finish = () => {
        clearInterval(ping); clearInterval(resub); clearInterval(watchdog);
        if (derivWs === ws) derivWs = null;
        if (derivCandleWaiter) { const w = derivCandleWaiter; derivCandleWaiter = null; w({ error: { code: "Disconnected" } }); }
        done();
      };
      ws.on("open", () => {
        opened = true;
        state.deriv = "streaming"; state.derivSince = Date.now(); backoff = 2_000;
        console.log(`[LiveFeed] Deriv connected (${url.split("?")[0]}) — ${Object.keys(DERIV_SYMBOL).length} instruments`);
        derivSubscribeAll(false);
      });
      ws.on("message", (raw) => {
        lastMsg = Date.now();
        let m: any; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (derivCandleWaiter && (m.msg_type === "candles" || m.msg_type === "history" || (m.error && (m.echo_req?.ticks_history || m.msg_type === "ticks_history")))) {
          const w = derivCandleWaiter; derivCandleWaiter = null; w(m); return;
        }
        if (m.error) {
          const key = `${m.echo_req?.ticks ?? m.msg_type}:${m.error.code}`;
          if (!derivErrLogged.has(key)) { derivErrLogged.add(key); console.warn(`[LiveFeed] Deriv ${key}: ${m.error.message}`); }
          return;
        }
        if (m.msg_type === "tick" && m.tick) {
          const sym = SYMBOL_OF_DERIV[m.tick.symbol];
          const q = Number(m.tick.quote), bid = Number(m.tick.bid), ask = Number(m.tick.ask);
          if (sym) onTick(sym, bid > 0 ? bid : q, ask > 0 ? ask : q, Number(m.tick.epoch) * 1000, "deriv-stream");
        }
      });
      ws.on("error", (e) => {
        state.lastError = `Deriv: ${e?.message || e}`;
        logDerivFailure(`error (${url.split("?")[0]}): ${e?.message || e}`);
      });
      ws.on("close", () => {
        if (state.deriv === "streaming") console.warn("[LiveFeed] Deriv disconnected — reconnecting");
        state.deriv = "reconnecting";
        if (!opened) derivHostIdx++;                 // never opened → try the next endpoint
        finish();
      });
    });
    await new Promise(r => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 60_000);
  }
}

const DERIV_GRAN: Record<string, number> = { "1min": 60, "5min": 300, "15min": 900, "30min": 1800, "1h": 3600, "4h": 14400, "1day": 86400 };
/**
 * Candles from Deriv over the open socket — TwelveData shape, NEWEST-first
 * (the forming candle included; callers drop it). Null when unavailable.
 */
export async function fetchDerivCandles(symbol: string, interval: string, outputsize: number): Promise<{ status: "ok"; values: any[]; meta: { source: string } } | null> {
  const d = DERIV_SYMBOL[symbol], g = DERIV_GRAN[interval];
  if (!d || !g || state.deriv !== "streaming") return null;
  const run = () => new Promise<any>(resolve => {
    const timer = setTimeout(() => { if (derivCandleWaiter === done) derivCandleWaiter = null; resolve(null); }, 10_000);
    const done = (m: any) => { clearTimeout(timer); resolve(m); };
    derivCandleWaiter = done;
    if (!derivSend({ ticks_history: d, end: "latest", count: Math.min(Math.max(outputsize, 1), 5000), style: "candles", granularity: g })) {
      clearTimeout(timer); derivCandleWaiter = null; resolve(null);
    }
  });
  const p = derivCandleChain.then(run, run);
  derivCandleChain = p.catch(() => undefined);
  const res: any = await p;
  if (!res || res.error || !Array.isArray(res.candles) || res.candles.length === 0) {
    if (res?.error) {
      const key = `candles:${d}:${res.error.code}`;
      if (!derivErrLogged.has(key)) { derivErrLogged.add(key); console.warn(`[LiveFeed] Deriv ${key}: ${res.error.message ?? ""}`); }
    }
    return null;
  }
  const values = res.candles
    .filter((c: any) => [c.open, c.high, c.low, c.close, c.epoch].every((x: any) => isFinite(Number(x))))
    .map((c: any) => ({ datetime: new Date(Number(c.epoch) * 1000).toISOString(), open: String(c.open), high: String(c.high), low: String(c.low), close: String(c.close), volume: "0" }))
    .reverse();
  // Deriv sometimes returns far less history than asked (e.g. 246 of 450 15-minute
  // candles) — then the next provider (Dukascopy) is used for this request.
  // ≥ 90% of what was asked: the rule engines, SMA200, the 210-bar indicator
  // warm-up AND the calibrated evidence model (≥ 400 bars) all depend on it.
  const needed = Math.floor(Math.min(outputsize, 1000) * 0.9);
  if (values.length < needed) {
    const key = `short:${d}:${g}`;
    if (!derivErrLogged.has(key)) { derivErrLogged.add(key); console.warn(`[LiveFeed] Deriv ${d} ${interval}: only ${values.length}/${outputsize} candles — using the next provider`); }
    return null;
  }
  return values.length ? { status: "ok", values, meta: { source: "deriv" } } : null;
}

// ─── Binance (crypto) — one request for both symbols every 2 s ────────
async function runBinancePoll(): Promise<void> {
  const syms = Object.values(BINANCE_LIVE);
  const back = Object.fromEntries(Object.entries(BINANCE_LIVE).map(([k, v]) => [v, k]));
  const url = `https://api.binance.com/api/v3/ticker/bookTicker?symbols=${encodeURIComponent(JSON.stringify(syms))}`;
  let fails = 0;
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = await res.json() as any[];
      const now = Date.now();
      for (const r of Array.isArray(rows) ? rows : []) {
        const sym = back[r.symbol];
        if (sym) onTick(sym, parseFloat(r.bidPrice), parseFloat(r.askPrice), now, "binance-live");
      }
      if (state.binance !== "streaming") { state.binance = "streaming"; state.binanceSince = now; console.log("[LiveFeed] Binance live prices on"); }
      fails = 0;
    } catch (e: any) {
      fails++;
      if (fails === 3) { state.binance = "failing"; console.warn(`[LiveFeed] Binance: ${e?.message || e}`); }
    }
    await new Promise(r => setTimeout(r, fails >= 3 ? 15_000 : 2_000));
  }
}

// ─── Yahoo Finance streamer — keyless FX ticks, the fallback when Deriv/OANDA are silent ─────
// Deriv's FX window opens Monday 00:00 UTC (dead Sun 21:00-24:00) and OANDA needs an account;
// Yahoo's public websocket streams spot FX all session long (~0.5 ticks/s per pair). Lowest
// priority: it never overrides a live OANDA/Deriv price, it only fills their gaps.
// USD-base pairs stream under Yahoo's short tickers (JPY=X = USD/JPY, ...): "USDJPY=X" never ticks.
const YAHOO_FX: Record<string, string> = {
  "EUR/USD": "EURUSD=X", "USD/JPY": "JPY=X", "GBP/USD": "GBPUSD=X", "GBP/JPY": "GBPJPY=X",
  "USD/CHF": "CHF=X", "AUD/USD": "AUDUSD=X", "NZD/USD": "NZDUSD=X", "USD/CAD": "CAD=X",
  "EUR/GBP": "EURGBP=X", "EUR/JPY": "EURJPY=X", "EUR/CHF": "EURCHF=X", "AUD/CAD": "AUDCAD=X",
};
const SYMBOL_OF_YAHOO: Record<string, string> = Object.fromEntries(Object.entries(YAHOO_FX).map(([k, v]) => [v, k]));

/** Minimal protobuf read of Yahoo's PricingData: field 1 = id (string), field 2 = price (float32). */
export function decodeYahooPricing(b: Buffer): { id: string; price: number } | null {
  let i = 0, id = "", price = NaN;
  const varint = (): number => { let r = 0, s = 0, x = 0; do { x = b[i++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80 && i < b.length); return r; };
  while (i < b.length) {
    const tag = varint(), field = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 0) varint();
    else if (wire === 1) i += 8;
    else if (wire === 2) { const len = varint(); if (field === 1) id = b.toString("utf8", i, i + len); i += len; }
    else if (wire === 5) { if (field === 2) price = b.readFloatLE(i); i += 4; }
    else return null;
    if (id && isFinite(price)) break;
  }
  return id && isFinite(price) && price > 0 ? { id, price } : null;
}

async function runYahooStream(): Promise<void> {
  let backoff = 2_000;
  for (;;) {
    await new Promise<void>((resolve) => {
      let alive = 0;
      const ws = new WebSocket("wss://streamer.finance.yahoo.com/?version=2", { headers: { Origin: "https://finance.yahoo.com", "User-Agent": "Mozilla/5.0" } });
      const watchdog = setInterval(() => { if (Date.now() - alive > 90_000 && alive) ws.terminate(); }, 30_000);
      ws.on("open", () => { alive = Date.now(); ws.send(JSON.stringify({ subscribe: Object.values(YAHOO_FX) })); });
      ws.on("message", (raw) => {
        alive = Date.now();
        try {
          const j = JSON.parse(raw.toString());
          const p = decodeYahooPricing(Buffer.from(String(j.message ?? ""), "base64"));
          const sym = p && SYMBOL_OF_YAHOO[p.id];
          if (sym && p) {
            // Yahoo sends float32 — round to the pair's real precision
            const dec = sym.includes("JPY") ? 3 : 5;
            const px = Number(p.price.toFixed(dec));
            onTick(sym, px, px, Date.now(), "yahoo-stream");
            if (state.yahoo !== "streaming") { state.yahoo = "streaming"; state.yahooSince = Date.now(); backoff = 2_000; console.log("[LiveFeed] Yahoo FX stream on (fallback ticks)"); }
          }
        } catch { /* ignore a malformed frame */ }
      });
      const done = () => { clearInterval(watchdog); resolve(); };
      ws.on("close", done);
      ws.on("error", (e) => { if (state.yahoo !== "failing") console.warn(`[LiveFeed] Yahoo stream: ${e?.message || e}`); state.yahoo = "failing"; });
    });
    await new Promise(r => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 60_000);
  }
}

let started = false;
/** Start the streams once (idempotent). */
export function startLiveFeed(): void {
  if (started) return;
  started = true;
  if (process.env.HAYO_LIVE_FEED === "off") { state.oanda = state.binance = "disabled"; return; }
  void runOandaStream();
  if (process.env.HAYO_DERIV_FEED !== "off") void runDeriv();
  void runBinancePoll();
  if (process.env.HAYO_YAHOO_FEED !== "off") void runYahooStream();
}
