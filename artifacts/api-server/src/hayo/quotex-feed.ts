/**
 * Quotex OTC feed — broker-generated OTC prices for the signal bot.
 *
 * OTC quotes exist only inside each broker; there is no public feed. Like the
 * community library pyquotex (github.com/cleitonleonel/pyquotex), this connects
 * to Quotex's socket.io websocket with the OWNER's session token and listens:
 *
 *   wss://ws2.<host>/socket.io/?EIO=3&transport=websocket
 *   -> 42["authorization",{"session":SSID,"isDemo":1,"tournamentId":0}]   <- "s_authorization"
 *   -> 42["instruments/update",{"asset":"EURUSD_otc","period":60}]        <- ticks [[asset,ts,price,dir]]
 *   -> 42["history/load",{"asset","index","time","offset","period"}]     <- {asset,index,data:[[t,o,c,h,l],...]}
 *   -> 42["tick"] every 5 s (app heartbeat), "2" every pingInterval (Engine.IO v3 ping)
 *
 * Configuration (Railway variables, set by the owner — never typed by the assistant):
 *   QUOTEX_SSID     session token: Quotex trade page (DEMO account) -> DevTools console -> window.settings.token
 *   QUOTEX_HOST     default "quotex.com" (some regions use qxbroker.com / market-qx.pro)
 *   QUOTEX_COOKIES  optional raw Cookie header, only if the websocket refuses without it
 *   QUOTEX_DEMO     "1" (default) demo session, "0" real
 * Unofficial and reverse-engineered: Quotex can change it or restrict the account. Read-only: no orders.
 */
import WebSocket from "ws";
import { ingestTick } from "./live-feed";

export const OTC_PAIRS: Record<string, { symbol: string; asset: string; base: string }> = Object.fromEntries(
  ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "EURJPY", "GBPJPY", "EURGBP", "NZDUSD", "AUDCAD", "EURCHF"]
    .map(p => [`${p}_OTC`, { symbol: `${p.slice(0, 3)}/${p.slice(3)} OTC`, asset: `${p}_otc`, base: p }]),
);
const PAIR_OF_ASSET: Record<string, string> = Object.fromEntries(Object.entries(OTC_PAIRS).map(([k, v]) => [v.asset.toLowerCase(), k]));

export interface QBar { t: number; o: number; h: number; l: number; c: number }
const state = {
  status: "off" as "off" | "not-configured" | "connecting" | "authorized" | "rejected" | "error",
  since: 0, lastError: "", lastTick: 0, ticks: 0,
};
let ws: WebSocket | null = null;
let started = false;
let pendingEvent = "";                                   // socket.io "451-[event,{_placeholder}]" awaiting its binary frame
const waiters = new Map<string, (rows: QBar[]) => void>();
let reqIndex = Math.floor(Date.now() / 1000);

export function quotexConfigured(): boolean { return !!(process.env.QUOTEX_SSID || "").trim(); }
export function quotexStatus() { return { ...state, configured: quotexConfigured(), host: host() }; }
const host = () => (process.env.QUOTEX_HOST || "quotex.com").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

function send(msg: string): void { if (ws && ws.readyState === WebSocket.OPEN) ws.send(msg); }

/** Parse one inbound frame (text or binary). Exported for tests. */
export function handleQuotexFrame(raw: any, isBinary = false): void {
  const buf = typeof raw === "string" ? Buffer.from(raw) : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
  let s = buf.toString("utf8");
  if (!isBinary && typeof raw !== "string" && buf[0] === 0x04) isBinary = true;
  if (isBinary || buf[0] === 0x04) s = s.replace(/^[^[{]*/, "");   // socket.io binary attachment: strip the 0x04 marker
  else {
    if (s.startsWith("0{")) {                                         // Engine.IO open: start pinging at the server's interval
      try { const o = JSON.parse(s.slice(1)); startPing(Number(o.pingInterval) || 25_000); } catch { startPing(25_000); }
      return;
    }
    if (s === "3" || s === "40" || s === "2") { if (s === "2") send("3"); return; }
    if (s.includes("s_authorization")) { setStatus("authorized"); subscribeAll(); return; }
    if (s.includes("authorization/reject")) { setStatus("rejected", "authorization rejected — QUOTEX_SSID expired or invalid"); ws?.close(); return; }
    const ph = s.match(/^\d+-\["([^"]+)"/);                           // 451-["history/load",{"_placeholder":true,...}]
    if (ph) { pendingEvent = ph[1]; return; }
    s = s.replace(/^\d+/, "");
  }
  if (!s || (s[0] !== "[" && s[0] !== "{")) return;
  let data: any;
  try { data = JSON.parse(s); } catch { return; }
  const ev = pendingEvent; pendingEvent = "";
  // ticks may also arrive wrapped in a text event: ["quotes/stream", [[asset, ts, price, dir], ...]]
  if (Array.isArray(data) && typeof data[0] === "string" && Array.isArray(data[1]) && Array.isArray(data[1][0])) data = data[1];
  // ticks: [[asset, ts, price, direction], ...]
  if (Array.isArray(data) && Array.isArray(data[0]) && typeof data[0][0] === "string") {
    for (const row of data) {
      const pair = PAIR_OF_ASSET[String(row[0]).toLowerCase()];
      const ts = Number(row[1]), px = Number(row[2]);
      if (!pair || !(px > 0) || !isFinite(ts)) continue;
      const at = ts > 1e12 ? ts : Math.round(ts * 1000);
      ingestTick(OTC_PAIRS[pair].symbol, px, Math.min(at, Date.now()), "quotex-otc");
      state.lastTick = Date.now(); state.ticks++;
    }
    return;
  }
  // candle history (history/load, history/list/v2): {asset, index?, period?, data|candles:[[t,o,c,h,l],...]}
  const obj = Array.isArray(data) && data.length === 1 ? data[0] : Array.isArray(data) && typeof data[0] === "string" ? data[1] : data;
  if (obj && typeof obj === "object" && !Array.isArray(obj) && obj.asset && (obj.data || obj.candles)) {
    const rows: QBar[] = [];
    for (const c of (obj.data || obj.candles) as any[]) {
      if (Array.isArray(c) && c.length >= 5) rows.push({ t: Number(c[0]), o: +c[1], c: +c[2], h: +c[3], l: +c[4] });
      else if (c && typeof c === "object" && "time" in c) rows.push({ t: Number(c.time), o: +c.open, c: +c.close, h: +c.high, l: +c.low });
    }
    rows.sort((a, b) => a.t - b.t);
    const keyIdx = `${String(obj.asset).toLowerCase()}|${obj.index ?? ""}`;
    const key = `${String(obj.asset).toLowerCase()}|`;
    (waiters.get(keyIdx) ?? waiters.get(key))?.(rows);
    waiters.delete(keyIdx); waiters.delete(key);
  }
  void ev;
}

function setStatus(st: typeof state.status, err = ""): void {
  if (state.status !== st) {
    state.status = st; state.since = Date.now();
    if (st === "authorized") console.log("[Quotex] OTC feed authorized — streaming", Object.keys(OTC_PAIRS).length, "pairs");
    else if (st === "rejected" || st === "error") console.warn(`[Quotex] ${st}: ${err}`);
  }
  if (err) state.lastError = err;
}

let pingTimer: ReturnType<typeof setInterval> | null = null;
let beatTimer: ReturnType<typeof setInterval> | null = null;
function startPing(ms: number): void {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = setInterval(() => send("2"), Math.max(5_000, ms - 1_000));
}

function subscribeAll(): void {
  for (const p of Object.values(OTC_PAIRS)) send(`42["instruments/update",${JSON.stringify({ asset: p.asset, period: 60 })}]`);
}

/** Closed OTC candles (oldest-first) from history/load; [] on timeout. */
export async function quotexCandles(pair: string, periodSec: number, count: number, timeoutMs = 8_000): Promise<QBar[]> {
  const p = OTC_PAIRS[pair];
  if (!p || state.status !== "authorized") return [];
  const index = ++reqIndex;
  const now = Math.floor(Date.now() / 1000);
  const wkey = `${p.asset.toLowerCase()}|${index}`;           // replies are matched lower-cased
  const rows = await new Promise<QBar[]>((resolve) => {
    const t = setTimeout(() => { waiters.delete(wkey); resolve([]); }, timeoutMs);
    waiters.set(wkey, (r) => { clearTimeout(t); resolve(r); });
    send(`42["history/load",${JSON.stringify({ asset: p.asset, index, time: now, offset: periodSec * count, period: periodSec })}]`);
  });
  const cur = Math.floor(now / periodSec) * periodSec;
  return rows.filter(b => b.t < cur && b.h >= b.l && b.c > 0).slice(-count);   // closed candles only
}

async function run(): Promise<void> {
  let backoff = 3_000;
  for (;;) {
    const ssid = (process.env.QUOTEX_SSID || "").trim();
    if (!ssid) { setStatus("not-configured"); await new Promise(r => setTimeout(r, 60_000)); continue; }
    setStatus("connecting");
    await new Promise<void>((resolve) => {
      const h = host();
      const headers: Record<string, string> = {
        Origin: `https://${h}`, Referer: `https://${h}/en/trade`, "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      };
      if (process.env.QUOTEX_COOKIES) headers.Cookie = process.env.QUOTEX_COOKIES;
      const url = process.env.QUOTEX_WSS_URL || `wss://ws2.${h}/socket.io/?EIO=3&transport=websocket`;
      const sock: any = new WebSocket(url, { headers });   // project ws typings are minimal
      ws = sock;
      sock.on("open", () => {
        send(`42["authorization",${JSON.stringify({ session: ssid, isDemo: process.env.QUOTEX_DEMO === "0" ? 0 : 1, tournamentId: 0 })}]`);
        if (beatTimer) clearInterval(beatTimer);
        beatTimer = setInterval(() => send('42["tick"]'), 5_000);
      });
      sock.on("message", (d: any, isBinary: any) => handleQuotexFrame(d, !!isBinary));
      sock.on("unexpected-response", (_req: any, res: any) => { setStatus("error", `HTTP ${res.statusCode} on websocket upgrade (Cloudflare/region? try QUOTEX_HOST or QUOTEX_COOKIES)`); });
      sock.on("error", (e: any) => setStatus("error", e?.message || String(e)));
      sock.on("close", () => {
        if (beatTimer) clearInterval(beatTimer); if (pingTimer) clearInterval(pingTimer);
        resolve();
      });
    });
    const wasAuthorized = state.status === "authorized";
    if (state.status !== "rejected") setStatus("error", state.lastError || "disconnected");
    backoff = wasAuthorized ? 3_000 : Math.min(backoff * 2, state.status === "rejected" ? 10 * 60_000 : 120_000);
    await new Promise(r => setTimeout(r, backoff));
  }
}

/** Start once (idempotent). Without QUOTEX_SSID it idles and re-checks every minute. */
export function startQuotexFeed(): void {
  if (started || process.env.HAYO_QUOTEX_FEED === "off") return;
  started = true;
  void run();
}

// Connect at server boot when a token is configured (the scanner then has OTC ticks ready, and the
// connection result shows up in the logs right after a deploy).
if ((process.env.QUOTEX_SSID || "").trim() && process.env.HAYO_QUOTEX_FEED !== "off") startQuotexFeed();
