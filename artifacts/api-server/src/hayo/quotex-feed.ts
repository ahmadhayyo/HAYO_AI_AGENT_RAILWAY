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
import {validBar,rollup} from "./signal-engine";
import { ingestTick, recentTicks } from "./live-feed";
import { createHmac, timingSafeEqual } from "crypto";

// OTC registry: defaults below + every "*_otc" instrument Quotex lists (registered at runtime from the
// bridge's instruments list). Exotic OTC pairs (USDCOP, USDPKR, ...) have NO live-market twin, so the
// bot can only ever price them from Quotex itself.
// The ACTUAL OTC assets Quotex lists (confirmed by the owner, Dec-2026). Majors + common crosses, then
// the local-currency exotics. Only these are ever registered — any other *_otc Quotex sends is ignored,
// so the picker stays clean. (Note Quotex uses BRLUSD_otc, not USDBRL.)
const MAJOR_OTC = ["EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD", "NZDUSD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "GBPJPY",
  "GBPNZD", "NZDCAD", "NZDCHF", "NZDJPY", "AUDCHF", "AUDJPY", "AUDNZD", "CADCHF", "CADJPY", "CHFJPY", "EURAUD", "EURCAD", "EURNZD", "GBPAUD", "GBPCAD", "GBPCHF", "BTCUSD"];
const EXOTIC_OTC = ["USDARS", "USDBDT", "USDCOP", "USDDZD", "USDEGP", "USDIDR", "USDINR", "USDMXN", "USDPKR", "USDZAR", "BRLUSD"];
const SUPPORTED_OTC = new Set([...MAJOR_OTC, ...EXOTIC_OTC]);
export const OTC_PAIRS: Record<string, { symbol: string; asset: string; base: string; name?: string; exotic: boolean }> = {};
const PAIR_OF_ASSET: Record<string, string> = {};
const otcListeners: ((pair: string, symbol: string) => void)[] = [];
/** Called by the bot to mirror new OTC instruments into its pair list. */
export function onOtcRegistered(cb: (pair: string, symbol: string) => void): void { otcListeners.push(cb); for (const [k, v] of Object.entries(OTC_PAIRS)) cb(k, v.symbol); }
export function registerOtcAsset(asset: string, name?: string): string | null {
  const a = String(asset).trim();
  if (!/^[A-Za-z0-9#.]{3,16}_otc$/i.test(a)) return null;
  const pair = a.toUpperCase().replace(/[#.]/g, "");                 // "USDBDT_otc" -> "USDBDT_OTC"
  if (OTC_PAIRS[pair]) { if (name) OTC_PAIRS[pair].name = name; return pair; }
  const base = pair.replace(/_OTC$/, "");
  if (!SUPPORTED_OTC.has(base)) return null;                          // only the real Quotex OTC list — ignore anything else
  const symbol = /^[A-Z]{6}$/.test(base) ? `${base.slice(0, 3)}/${base.slice(3)} OTC` : `${base} OTC`;
  OTC_PAIRS[pair] = { symbol, asset: a, base, name, exotic: EXOTIC_OTC.includes(base) };
  PAIR_OF_ASSET[a.toLowerCase()] = pair;
  for (const cb of otcListeners) cb(pair, symbol);
  return pair;
}
for (const p of [...MAJOR_OTC, ...EXOTIC_OTC]) registerOtcAsset(`${p}_otc`);

// Per-asset state from Quotex: open flag (instruments list field 14) + last tick time.
const otcOpenFlag = new Map<string, boolean>();          // asset(lower) -> open per Quotex
const otcLastTick = new Map<string, number>();           // asset(lower) -> ms
const flagAt=new Map<string,number>();
export function otcHealth(pair:string) {
  const a=OTC_PAIRS[pair]?.asset.toLowerCase();
  if (!a || otcOpenFlag.get(a)===false) return "closed";
  if (otcOpenFlag.get(a)!==true || Date.now()-(flagAt.get(a)??0)>150000) return "unknown";
  const t=otcLastTick.get(a);
  if(!t)return "warming";
  return Date.now()-t<=5000?"ready":"stale";
}
export function otcAssetOpen(pair:string){return otcHealth(pair)==="ready"}

// -- On-demand data ("want") -------------------------------------------------
// Quotex streams ticks only for followed assets and history only when asked. When the bot needs a pair
// (analysis, SUPER, scanner) it records a want; every bridge POST gets the wants back in its response,
// and the page follows the asset / loads the requested candle periods at once.
const wantAsset = new Map<string, number>();              // asset -> until(ms)
const wantHist = new Map<string, number>();               // `${asset}|${period}` -> last asked(ms), 0 = ask now
const WANT_TTL_MS = 3 * 60_000;
export function otcWant(pair: string, periods: number[] = []): void {
  const p = OTC_PAIRS[pair]; if (!p) return;
  wantAsset.set(p.asset, Date.now() + WANT_TTL_MS);
  for (const per of periods) {
    const k = `${p.asset}|${per}`;
    // The caller has already checked the extended series. Recent but gappy data also needs repair.
    if (Date.now() - (wantHist.get(k) ?? 0) > 20_000) wantHist.set(k, 0);
  }
}
function takeWants(): { want: string[]; hist: [string, number][] } {
  const now = Date.now(), want: string[] = [], hist: [string, number][] = [];
  for (const [a, until] of wantAsset) { if (until > now) want.push(a); else wantAsset.delete(a); }
  for (const [k, at] of wantHist) if (at === 0) {
    if (hist.length >= 8) break;
    const [a, per] = k.split("|");
    hist.push([a, Number(per)]); wantHist.set(k, now);
  }
  return { want, hist };
}
/** Wait (bounded) until the pair has a fresh tick and, if asked, enough candles at a period. */
export async function otcEnsure(pair: string, periodSec = 0, minBars = 0, timeoutMs = 7_000): Promise<void> {
  const p = OTC_PAIRS[pair]; if (!p || !bridgeLive()) return;
  otcWant(pair, periodSec ? [periodSec] : []);
  const a = p.asset.toLowerCase(), end = Date.now() + timeoutMs;
  const ok = () => Date.now() - (otcLastTick.get(a) ?? 0) < 5_000 && (!periodSec || bridgeCandles(pair, periodSec, minBars).length >= minBars);
  while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 400));
}
export function otcPairsState(): { id: string; label: string; open: boolean; exotic: boolean; flag: boolean | null; health:string }[] {
  return Object.entries(OTC_PAIRS).map(([id, v]) => ({ id, label: v.symbol, open: otcAssetOpen(id), health:otcHealth(id), exotic: v.exotic, flag: otcOpenFlag.get(v.asset.toLowerCase()) ?? null }));
}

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

// ── Browser bridge ────────────────────────────────────────────────────────
// Quotex sits behind Cloudflare: any non-browser websocket (Railway AND the owner's own PC with
// Node) gets HTTP 403 "cf-mitigated: challenge". Only a real, logged-in browser passes. So the
// owner's Quotex tab runs a small script (built in the bot page) that opens the SAME socket from
// inside the page and forwards OTC ticks + candles here (POST /api/otc/ingest/<token>).
const bridge = { lastTick: 0, ticks: 0, since: 0, candles: 0, lastBeat: 0, ws: -1, vis: "", posts: 0, diag: null as any };
const BRIDGE_FRESH_MS = 45_000;
const candleStore = new Map<string, QBar[]>();      // `${asset}|${period}` -> closed candles (oldest-first)
// Live = ticks arriving, OR the page is alive (heartbeat every 10 s) with its Quotex socket open.
const bridgeLive = () => Date.now() - bridge.lastTick < BRIDGE_FRESH_MS || (Date.now() - bridge.lastBeat < BRIDGE_FRESH_MS && bridge.ws === 1);

// One log line per minute while the bridge talks to us: what Quotex actually sends (ground truth for fixes).
const minute = { posts: 0, ticks: 0, assets: new Set<string>(), candles: {} as Record<string, number>, beats: 0 };
setInterval(() => {
  if (!minute.posts) return;
  const d = bridge.diag ?? {};
  console.log(`[Quotex] bridge 60s: posts=${minute.posts} beats=${minute.beats} ticks=${minute.ticks} ticking=${minute.assets.size}`
    + ` candles=${JSON.stringify(minute.candles)} ws=${bridge.ws} vis=${bridge.vis} v=${d.v ?? "?"} opens=${d.opens ?? "?"} closes=${d.closes ?? "?"}`
    + ` codes=${JSON.stringify(d.codes ?? {})} rejects=${d.rejects ?? 0} sendFail=${d.sendFail ?? 0} ev=${JSON.stringify(d.ev ?? {}).slice(0, 300)}`);
  minute.posts = minute.ticks = minute.beats = 0; minute.assets.clear(); minute.candles = {};
}, 60_000).unref?.();

export function quotexStatus() {
  const live = bridgeLive();
  return {
    ...state,
    status: live ? ("authorized" as const) : state.status,
    mode: live ? "bridge" : state.status === "authorized" ? "server" : "none",
    configured: quotexConfigured() || bridge.ticks > 0,
    host: host(),
    bridge: { ...bridge, live },
  };
}

/** Per-user bridge token: `${userId}.${hmac}` — stable, unguessable, no storage needed. */
export function bridgeTokenFor(userId: number): string {
  const secret = process.env.QUOTEX_BRIDGE_SECRET || process.env.DATABASE_URL || "hayo-bridge";
  return `${userId}.${createHmac("sha256", secret).update(`otc-bridge:${userId}`).digest("hex").slice(0, 32)}`;
}
export function verifyBridgeToken(token: string): number | null {
  const id = Number(String(token).split(".")[0]);
  if (!Number.isInteger(id) || id <= 0) return null;
  const want = bridgeTokenFor(id);
  if (token.length !== want.length) return null;
  return timingSafeEqual(Buffer.from(token), Buffer.from(want)) ? id : null;
}

/** Ingest a batch from the browser bridge:
 *  {ticks:[[asset, ts, price], ...], candles:{asset, period, data}, instruments:[[asset, open, name], ...]} */
export function bridgeIngest(body: any): { ticks: number; candles: number; instruments: number; want: string[]; hist: [string, number][] } {
  let n = 0, c = 0, ins = 0;
  const now = Date.now();
  bridge.posts++; minute.posts++;
  if (body?.hb && typeof body.hb === "object") {
    const wasLive = bridgeLive();
    bridge.lastBeat = now; bridge.ws = Number(body.hb.ws ?? -1); bridge.vis = String(body.hb.vis ?? "").slice(0, 12); minute.beats++;
    if (body.hb.diag && typeof body.hb.diag === "object") bridge.diag = body.hb.diag;
    if (!wasLive && bridgeLive()) { bridge.since = now; console.log("[Quotex] browser bridge live (heartbeat, Quotex socket open)"); }
  }

  for (const row of Array.isArray(body?.instruments) ? body.instruments.slice(0, 600) : []) {
    const asset = String(row?.[0] ?? "");
    const pair = registerOtcAsset(asset, typeof row?.[2] === "string" ? row[2].slice(0, 40) : undefined);
    if (pair && [false,true,0,1].includes(row[1])) { otcOpenFlag.set(asset.toLowerCase(), !!row[1]); flagAt.set(asset.toLowerCase(),now); ins++; }
  }
  for (const row of Array.isArray(body?.ticks) ? body.ticks.slice(0, 5000) : []) {
    const asset = String(row?.[0] ?? "");
    const pair = PAIR_OF_ASSET[asset.toLowerCase()] ?? registerOtcAsset(asset);
    const ts = Number(row?.[1]), px = Number(row?.[2]);
    if (!pair || !(px > 0) || !isFinite(ts)) continue;
    const stamp=ts>1e12?ts:Math.round(ts*1000);
    if(!Number.isFinite(px)||stamp>now+2000||stamp<(otcLastTick.get(asset.toLowerCase())??0))continue;
    const at=Math.min(stamp,now);
    if (now - at > 120_000) continue;                                   // ignore stale replays
    ingestTick(OTC_PAIRS[pair].symbol, px, at, "quotex-bridge");
    otcLastTick.set(OTC_PAIRS[pair].asset.toLowerCase(), at);
    minute.assets.add(pair);
    n++;
  }
  const cd = body?.candles;
  if (cd && PAIR_OF_ASSET[String(cd.asset).toLowerCase()] && Array.isArray(cd.data) && [5,10,15,30,60,300,900,3600].includes(Number(cd.period))) {
    const rows: QBar[] = [];
    for (const x of cd.data.slice(-2000)) if (Array.isArray(x) && x.length >= 5) rows.push({ t: Number(x[0]), o: +x[1], c: +x[2], h: +x[3], l: +x[4] });
    rows.sort((a, b) => a.t - b.t);
    while(rows.length && rows[rows.length-1].t+Number(cd.period)>now/1000)rows.pop();
    const key=String(cd.asset).toLowerCase()+"|"+Number(cd.period);
    const existing=candleStore.get(key)??[];
    if (rows.length && rows.every((b,i)=>validBar(b)&&b.t%Number(cd.period)===0&&b.t<=now/1000&&(i===0||b.t>rows[i-1].t))
        && (!existing.length||existing[existing.length-1].t<=rows[rows.length-1].t)) {
      candleStore.set(`${String(cd.asset).toLowerCase()}|${Number(cd.period)}`, rows); c = rows.length; bridge.candles++;
      minute.candles[String(cd.period)] = (minute.candles[String(cd.period)] ?? 0) + 1;
    }
  }
  if (n) {
    if (!bridgeLive()) { bridge.since = now; console.log("[Quotex] browser bridge live — OTC ticks arriving"); }
    bridge.lastTick = now; bridge.ticks += n; minute.ticks += n;
  }
  return { ticks: n, candles: c, instruments: ins, ...takeWants() };
}

/** Bridge candles extended to "now" with bars built from the bridged live ticks. */
function bridgeCandles(pair: string, periodSec: number, count: number): QBar[] {
  const p = OTC_PAIRS[pair];
  let stored = candleStore.get(`${p.asset.toLowerCase()}|${periodSec}`) ?? [];
  // seconds frame Quotex did not deliver at its own period -> build it from 5 s history
  if (!stored.length && periodSec < 60 && periodSec % 5 === 0) stored = rollup(candleStore.get(`${p.asset.toLowerCase()}|5`) ?? [],5,periodSec,Date.now()/1000);
  const cur = Math.floor(Date.now() / 1000 / periodSec) * periodSec;
  const lastT = stored.length ? stored[stored.length - 1].t : 0;
  const ext: QBar[] = [];
  for (const tk of recentTicks(p.symbol, (lastT + periodSec) * 1000)) {
    const k = Math.floor(tk.at / 1000 / periodSec) * periodSec;
    if (k <= lastT || k >= cur) continue;
    const b = ext[ext.length - 1];
    if (b && b.t === k) { b.h = Math.max(b.h, tk.bid); b.l = Math.min(b.l, tk.bid); b.c = tk.bid; }
    else ext.push({ t: k, o: tk.bid, h: tk.bid, l: tk.bid, c: tk.bid });
  }
  return [...stored.filter(b => b.t < cur), ...ext].slice(-count);
}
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
  if(Array.isArray(data)&&Array.isArray(data[0])&&data[0].length>14){
    bridgeIngest({instruments:data.map(r=>[r[1],r[14],r[2]])});return;
  }
  // ticks: [[asset, ts, price, direction], ...]
  if (Array.isArray(data) && Array.isArray(data[0]) && typeof data[0][0] === "string") {
    for (const row of data) {
      const pair = PAIR_OF_ASSET[String(row[0]).toLowerCase()];
      const ts = Number(row[1]), px = Number(row[2]);
      if (!pair || !(px > 0) || !isFinite(ts)) continue;
      const at = ts > 1e12 ? ts : Math.round(ts * 1000);
      ingestTick(OTC_PAIRS[pair].symbol, px, Math.min(at, Date.now()), "quotex-otc");
      otcLastTick.set(OTC_PAIRS[pair].asset.toLowerCase(), Math.min(at,Date.now()));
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
  send('42["instruments/get"]');
  for (const p of Object.values(OTC_PAIRS)) send(`42["instruments/update",${JSON.stringify({ asset: p.asset, period: 60 })}]`);
}

/** Closed OTC candles (oldest-first) from history/load; [] on timeout. */
export async function quotexCandles(pair: string, periodSec: number, count: number, timeoutMs = 8_000): Promise<QBar[]> {
  const p = OTC_PAIRS[pair];
  if (!p) return [];
  if (bridgeLive() || state.status !== "authorized") {
    if (!bridgeLive()) return [];
    const need = Math.min(count, 60);
    let r = bridgeCandles(pair, periodSec, count);
    if (r.length < need && timeoutMs>0) { await otcEnsure(pair, periodSec, need, Math.min(timeoutMs, 6_000)); r = bridgeCandles(pair, periodSec, count); }
    return r;
  }
  const index = ++reqIndex;
  const now = Math.floor(Date.now() / 1000);
  const wkey = `${p.asset.toLowerCase()}|${index}`;           // replies are matched lower-cased
  const rows = await new Promise<QBar[]>((resolve) => {
    const t = setTimeout(() => { waiters.delete(wkey); resolve([]); }, timeoutMs||4000);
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
        let beats=0;
        beatTimer = setInterval(() => {send('42["tick"]');if(++beats%12===0)send('42["instruments/get"]')}, 5_000);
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

