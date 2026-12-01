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
 *  • BTC, ETH — Binance public ticker (keyless), one request for both every 2 s.
 *
 * Prices are BID, like the MT4 chart (and the bid-side Dukascopy candles).
 * From the ticks it also builds the forming candle (real open / high / low),
 * so the indicator engines read the same bar the chart shows.
 *
 * Symbols use the TwelveData convention ("EUR/USD", "XAU/USD", "DJIA", "CL").
 */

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

const FRESH_MS = 15_000;          // a tick older than this is not "live"
const MINUTES_KEPT = 1500;        // > 1 day of 1-minute bars per instrument

const ticks = new Map<string, LiveTick>();
const minutes = new Map<string, MinuteBar[]>();   // oldest-first
// Since when each instrument has been covered WITHOUT a gap (a bar built from
// ticks is only trusted when the stream saw its whole life).
const coveredSince = new Map<string, number>();
const state = { oanda: "off" as string, binance: "off" as string, oandaSince: 0, binanceSince: 0, lastError: "" };

function onTick(symbol: string, bid: number, ask: number, at: number, source: string): void {
  if (!(bid > 0) || !(ask > 0) || !isFinite(at)) return;
  const prev = ticks.get(symbol);
  if (!prev || at - prev.at > 30_000) coveredSince.set(symbol, at);   // first tick or a gap
  ticks.set(symbol, { price: bid, bid, ask, at, source });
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
  return state.oanda === "streaming" || state.binance === "streaming";
}

export function liveFeedStatus(): { oanda: string; binance: string; oandaSince: number; binanceSince: number; lastError: string; instruments: { symbol: string; ageMs: number; source: string }[] } {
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

let started = false;
/** Start the streams once (idempotent). */
export function startLiveFeed(): void {
  if (started) return;
  started = true;
  if (process.env.HAYO_LIVE_FEED === "off") { state.oanda = state.binance = "disabled"; return; }
  void runOandaStream();
  void runBinancePoll();
}
