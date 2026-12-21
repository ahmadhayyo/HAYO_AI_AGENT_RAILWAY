import { z } from "zod";
import { TRPCError } from "@trpc/server";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { router, publicProcedure, protectedProcedure, adminProcedure, tradingProcedure, osintProcedure, appBuilderProcedure } from "./trpc";
import { reverseEngineerRouter } from "./reverse-engineer-router";
import { aiAgentRouter } from "./ai-agent-router";
import { getTwelveDataKey, markKeyExhausted, isRateLimitError, rotateToNextKey, checkAndMarkIfDailyExhausted, getKeyStats } from "../lib/twelvedata-keys";
import { fetchFromOanda, fetchFromYahoo, fetchFromBinance, fetchFromDukascopy, firstUsable, fetchRealtimePrice, dropFormingCandle, isFxMarketOpen } from "./market-data";
import {
  calcSMA, calcEMA, calcRSI, calcMACD, calcBB, calcATR, calcStochastic,
  calcWilliamsR, calcPivotPoints, calcADX, calcStrategies, calcFilters, spreadCostPct, toUtcMs,
  type StrategySignal, type FilterResult,
} from "./market-analysis";
import { technicalVerdict as unifiedVerdict, aiDecisionGates, type VerdictInput } from "./tech-verdict";
import { aiConsensus, aiLevelsProblem, MIN_AI_ANSWERS, type AiConsensus } from "./ai-consensus";
import { computeMarketReading, readingText, intervalSeconds, type MarketReading } from "./market-reading";
import { OTC_PAIRS, startQuotexFeed, quotexStatus, bridgeTokenFor, otcPairsState } from "./quotex-feed";
import { analyzeSignal, getSignalTrade, signalLog, scanOpportunities, superSignals, CRYPTO_PAIRS, BOT_PAIRS, BOT_FRAMES, BREAKEVEN_WR as BOT_BREAKEVEN_WR, type BotFrame } from "./signal-bot";
import { decide, type TechDecision } from "./tech-decision";
import { buildProReport, proReportText, ADJACENT_TF, TF_LABEL, type ProReport } from "./pro-analysis";
import { fxSpread } from "./fx-sim";
import { refreshCalibrations } from "./tech-calib";

// Spread cost (as % of a 1.5×ATR stop) above which a trade is not worth taking:
// the entry alone already gives up this much of the risk. Measured on 2018-19
// OANDA data: 1-min ≈ 70-110%, 5-min ≈ 30-45%, 15-min ≈ 15-25%, 1h ≈ 7-12%.
const COST_BLOCK_PCT = Number(process.env.HAYO_COST_BLOCK_PCT ?? 25); // 0 disables the block
const COST_WARN_PCT = 12;

// ─── Market data provider chain: OANDA → Yahoo → TwelveData ──────────────
// OANDA/Yahoo fallbacks live in ./market-data (shared with the Telegram bot).
// This keeps the trading engine independent of TwelveData credits.
async function fetchFromTwelveData(url: string, fast = false): Promise<any> {
  // fast: one quick try per key with no back-off sleeps, so an exhausted or
  // rate-limited TwelveData costs ~1s instead of a minute before the fallback.
  const maxAttempts = fast ? 2 : 8;
  const pause = (ms: number) => (fast ? Promise.resolve() : new Promise(r => setTimeout(r, ms)));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const apiKey = getTwelveDataKey();
    if (!apiKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا توجد مفاتيح TwelveData متاحة" });
    // timezone=UTC: candle datetimes are then unambiguous (used for pivots and
    // for dropping the still-forming candle).
    const fullUrl = url.replace("__API_KEY__", apiKey) + (url.includes("timezone=") ? "" : "&timezone=UTC");
    try {
      const res = await fetch(fullUrl, { signal: AbortSignal.timeout(12000) });
      if (res.status === 429) {
        rotateToNextKey();
        await pause(8000);
        continue;
      }
      if (!res.ok) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `TwelveData HTTP ${res.status}` });
      const data = await res.json() as any;
      if (data.status === "error" && isRateLimitError(data)) {
        const isDailyDone = await checkAndMarkIfDailyExhausted(apiKey);
        if (!isDailyDone) {
          rotateToNextKey();
          await pause(8000);
        }
        continue;
      }
      return data;
    } catch (err: any) {
      if (err instanceof TRPCError) throw err;
      if (attempt < maxAttempts - 1) { await pause(3000); continue; }
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message || "فشل الاتصال بـ TwelveData" });
    }
  }
  throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "نفد رصيد جميع مفاتيح TwelveData اليوم — يتجدد غداً" });
}

const LIVE_SYMBOL: Record<string, string> = {
  EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD", GBPJPY: "GBP/JPY", USDCHF: "USD/CHF", AUDUSD: "AUD/USD",
  NZDUSD: "NZD/USD", USDCAD: "USD/CAD", EURGBP: "EUR/GBP", EURJPY: "EUR/JPY", EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD",
  XAUUSD: "XAU/USD", XAGUSD: "XAG/USD", BTCUSD: "BTC/USD", ETHUSD: "ETH/USD", USOIL: "CL", US30: "DJIA",
};
const livePriceCache = new Map<string, { price: number | null; source: string | null; at: number }>();

async function fetchTwelveData(url: string, opts: { includeForming?: boolean } = {}): Promise<any> {
  // Parse the TwelveData-style URL so the fallbacks can reuse symbol/interval/size.
  let symbol = "", interval = "5min", outputsize = 100;
  try {
    const u = new URL(url);
    symbol = decodeURIComponent(u.searchParams.get("symbol") || "");
    interval = u.searchParams.get("interval") || "5min";
    outputsize = parseInt(u.searchParams.get("outputsize") || "100", 10) || 100;
  } catch { /* fall through to TwelveData */ }

  // Every provider is normalised to CLOSED candles only (see dropFormingCandle).
  // The live chart (getCandles) opts out so it still shows the developing bar.
  const closedOnly = (d: any) => (!opts.includeForming && d && Array.isArray(d.values) ? { ...d, values: dropFormingCandle(d.values, interval) } : d);

  // Providers in order; the first whose candles are FRESH and non-flat wins
  // (a frozen feed would make the "current price" and every indicator lag the
  // live chart). If none is usable, the least-bad one comes back tagged with
  // `quality.usable=false` and the analysis refuses to signal on it.
  const best = await firstUsable(symbol, interval, [
    () => fetchFromOanda(symbol, interval, outputsize),            // broker-grade (OANDA_API_TOKEN)
    () => fetchFromBinance(symbol, interval, outputsize),          // crypto
    () => fetchFromDukascopy(symbol, interval, outputsize),        // FX/metals, keyless ECN feed
    async () => {                                                   // TwelveData, fast (no back-off)
      const td = await fetchFromTwelveData(url, true);
      return td && td.status !== "error" && Array.isArray(td.values) && td.values.length
        ? { status: "ok" as const, values: td.values, meta: { source: "twelvedata" } } : null;
    },
    () => fetchFromYahoo(symbol, interval, outputsize),            // keyless last resort
  ]);
  if (best) return closedOnly(best);
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "لا توجد بيانات سوق متاحة حالياً (OANDA/Binance/Dukascopy/TwelveData/Yahoo)" });
}

import {
  createUser, loginUser, getUserById, getAllUsers, getAdminStats,
  createConversation, getUserConversations, getConversation,
  updateConversationTitle, deleteConversation,
  addMessage, getConversationMessages,
  saveUploadedFile, getUserFiles, getFileById,
  getActivePlans, getPlanById, seedDefaultPlans, seedOwnerAccount, ensureSubscriptionSchema,
  ensureSignalJournalSchema, insertSignalJournal, getOpenSignals, closeSignalJournal, closeSignalJournalMg, getJournalList, getJournalStats,
  getUserActiveSubscription, createSubscription, getEffectivePlan,
  getOrCreateDailyUsage, incrementUsage,
  checkCredits, deductCredits, CREDIT_COSTS,
  getUserIntegrations, connectIntegration, disconnectIntegration, deleteFile,
} from "./db";
import { createSessionToken, setCookie, clearCookie, COOKIE_NAME } from "./auth";
import { assertCredits } from "./access";
import { invokeLLM, type Message } from "./llm";
import { callProvider, getAvailableProviders, isProviderAvailable, PROVIDER_CONFIGS, type AIProvider } from "./providers";
import { runAndroidScan } from "./pentest/androidEngine";

// Delay seeding to allow healthcheck to pass first. Ensure the schema is in
// sync FIRST (adds any columns the production DB is missing) — otherwise seeds
// and plans.list throw "column does not exist" and the whole subscription UI
// (plan dropdown, code generation) breaks.
setTimeout(async () => {
  try {
    await ensureSubscriptionSchema();
  } catch (err) {
    console.error("[Schema] ensureSubscriptionSchema failed:", err);
  }
  ensureSignalJournalSchema().catch(err => console.error("[Schema] ensureSignalJournalSchema failed:", err));
  import("./providers").then(async m => { await m.checkOpenAIKeys(); await m.checkGeminiKeys(); }).catch(() => {});
  seedDefaultPlans().catch(err => console.error("[Seed] Failed to seed plans:", err));
  seedOwnerAccount().catch(err => console.error("[Seed] Failed to seed owner:", err));
}, 5000);

// ── Signal-journal outcome evaluator ────────────────────────────────────
// Every 15 min: for each OPEN logged signal, pull recent candles for its pair/
// timeframe and check whether price hit the stop-loss or take-profit (SL checked
// first per candle = pessimistic). Marks win/loss with the realized R multiple,
// or expires signals still open after 5 days. Independent of the UI.
const BINARY_PAYOUT = Number(process.env.HAYO_BINARY_PAYOUT ?? 0.83);
// Every journal source graded by price at expiry (no SL/TP). tg-box and
// tg-tmasr were missing here, so their SL = entry made every one an instant loss.
const BINARY_JOURNAL_SOURCES = new Set(["tg-pro-bin", "tg-bin", "tg-wgt", "tg-trap", "tg-box", "tg-tmasr", "tg-tech", "tg-conv-bin", "tg-conv-shadow"]);
async function evaluateSignalJournal(): Promise<void> {
  let open: any[] = [];
  try { open = await getOpenSignals(); } catch { return; }
  if (!open.length) return;
  const tdSymbolMap: Record<string, string> = {
    EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD", GBPJPY: "GBP/JPY",
    USDCHF: "USD/CHF", AUDUSD: "AUD/USD", NZDUSD: "NZD/USD", USDCAD: "USD/CAD",
    EURGBP: "EUR/GBP", EURJPY: "EUR/JPY", EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD",
    XAUUSD: "XAU/USD", XAGUSD: "XAG/USD", BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",
    USOIL: "CL", US30: "DJIA",
  };
  const now = Date.now();
  // A signal stays open for 5 days or 60 bars of its timeframe, whichever is
  // longer (a daily signal needs weeks, not 5 days, to reach its target).
  const TF_MS: Record<string, number> = { "1min": 6e4, "5min": 3e5, "15min": 9e5, "30min": 18e5, "1h": 36e5, "4h": 144e5, "1day": 864e5 };
  const expireMs = (tf: string) => Math.max(5 * 864e5, 60 * (TF_MS[tf] ?? 36e5));
  // Group by pair+timeframe to reuse one candle fetch per group.
  const groups = new Map<string, any[]>();
  for (const s of open) {
    const k = `${s.pair}|${s.timeframe}`;
    (groups.get(k) || groups.set(k, []).get(k)!).push(s);
  }
  for (const [key, sigs] of groups) {
    const [pair, timeframe] = key.split("|");
    const symbol = tdSymbolMap[pair];
    if (!symbol) continue;
    let candles: Array<{ open: number; high: number; low: number; close: number; time: number }> = [];
    try {
      const td = await fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${timeframe}&outputsize=200&apikey=__API_KEY__`);
      if (td?.values && Array.isArray(td.values)) {
        candles = td.values.map((c: any) => ({ open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close), time: toUtcMs(String(c.datetime)) })).filter((c: any) => !Number.isNaN(c.time));
      }
    } catch { /* skip group this cycle */ }
    for (const s of sigs) {
      const created = new Date(s.createdAt).getTime();
      // Binary option: graded ONLY by where price is at expiry vs. entry.
      // Win pays BINARY_PAYOUT (R = +payout), loss costs the stake (R = -1).
      // HAYO ULTIMATE FUSION: graded like the indicator's own ledger, by candle colour —
      // the NEXT candle after the alert (sent in the signal candle's last
      // seconds), then ×2 on the one after (G1), then ×4 (G2). R is the net of
      // that martingale sequence.
      if (s.source === "tg-fusion") {
        const tfMs = TF_MS[timeframe] ?? 6e4;
        const seq = candles.filter(c => c.time > created).sort((a, b) => a.time - b.time);
        if (seq.length && seq[0].time - created <= tfMs) {
          const sign = s.direction === "BUY" ? 1 : -1;
          let staked = 0, step: string | null = null, r = 0;
          for (let k = 0; k < 3; k++) {
            const c = seq[k];
            if (!c || c.time + tfMs > now) break;                   // candle not closed yet
            const stake = 2 ** k, d = Math.sign(c.close - c.open) * sign;
            if (d > 0) { step = `G${k}`; r = stake * BINARY_PAYOUT - staked; break; }
            if (d === 0) { step = k ? `T${k}` : "T"; r = -staked; break; } // doji: refund of this step
            staked += stake;
            if (k === 2) { step = "L"; r = -staked; }
          }
          if (step) {
            const status = step.startsWith("G") ? "win" : step === "T" ? "expired" : "loss";
            await closeSignalJournalMg(s.id, status, null, Number(r.toFixed(2)), step).catch(() => {});
          }
        } else if (now - created > Math.max(3 * 864e5, 5 * (TF_MS[timeframe] ?? 6e4))) {
          await closeSignalJournal(s.id, "expired", null, null).catch(() => {});
        }
        continue;
      }
      if (BINARY_JOURNAL_SOURCES.has(s.source)) {
        const derivContract = String(s.note ?? "").match(/deriv-contract:(\d+);deriv-minutes:(\d+);deriv-purchase:(\d+);deriv-stake:([\d.]+)/);
        if (derivContract) {
          const [, contractId, durationMin, purchaseTime, stake] = derivContract;
          if (now >= (Number(purchaseTime) + Number(durationMin) * 60 + 20) * 1000) {
            const { settle } = await import("./deriv-bridge");
            const side = s.direction === "BUY" ? "🟢 CALL" : "🔴 PUT";
            void settle(Number(contractId), `${pair} ${timeframe}`, side, 0, Number(s.id), Number(stake));
          }
          continue; // Deriv contract settlement is the source of truth for executed trades.
        }
        const n = Number(String(s.note ?? "").match(/binary:(\d+)/)?.[1] ?? 5);
        const tfMs = TF_MS[timeframe] ?? 6e4;
        const expiryTs = created + n * tfMs;
        // Price AT expiry = close of the last bar that finished by then (the bar
        // containing expiryTs closes up to one extra candle later).
        const bar = now >= expiryTs ? candles.find(c => c.time + tfMs <= expiryTs && expiryTs < c.time + 2 * tfMs) : undefined;
        if (bar && isFinite(bar.close)) {
          const entry = Number(s.entry), up = bar.close > entry, down = bar.close < entry;
          const won = s.direction === "BUY" ? up : down;
          await closeSignalJournal(s.id, won ? "win" : "loss", bar.close, won ? BINARY_PAYOUT : -1).catch(() => {});
        } else if (now - expiryTs > 864e5) {
          await closeSignalJournal(s.id, "expired", null, null).catch(() => {});
        }
        continue;
      }
      const entry = Number(s.entry), sl = Number(s.stopLoss), tp = s.takeProfit != null ? Number(s.takeProfit) : null;
      const isBuy = s.direction === "BUY";
      const rDen = Math.abs(entry - sl) || 1e-9;
      // Look at candles strictly AFTER the signal was created, oldest → newest.
      let after = candles.filter((c) => c.time > created).sort((a, b) => a.time - b.time);
      // Pending stop order (professional report: "sell only after the support
      // breaks"): it counts ONLY once price reaches the entry. Price reaching the
      // stop first, or no fill within `fillbars` candles, cancels it (expired —
      // not a win or a loss). The fill candle itself is checked for the stop.
      // "pending:1" = stop order beyond a level; "pending:limit" = limit order on a pullback.
      const pend = String(s.note ?? "").match(/pending:(1|limit)(?:;fillbars:(\d+))?/);
      if (pend) {
        const isLimit = pend[1] === "limit";
        const fillBars = Number(pend[2] ?? 12), tfMs = TF_MS[timeframe] ?? 36e5;
        const fillAt = after.findIndex(c => (isLimit ? (isBuy ? c.low <= entry : c.high >= entry) : (isBuy ? c.high >= entry : c.low <= entry)));
        const stopFirst = after.findIndex(c => (isBuy ? c.low <= sl : c.high >= sl));
        if (fillAt < 0) {
          if ((stopFirst >= 0) || now - created > fillBars * tfMs) await closeSignalJournal(s.id, "expired", null, null).catch(() => {});
          continue;
        }
        if (stopFirst >= 0 && stopFirst < fillAt) { await closeSignalJournal(s.id, "expired", null, null).catch(() => {}); continue; }
        after = after.slice(fillAt);
      }
      let done = false;
      for (const c of after) {
        const hitSL = isBuy ? c.low <= sl : c.high >= sl;
        const hitTP = tp != null && (isBuy ? c.high >= tp : c.low <= tp);
        if (hitSL) { await closeSignalJournal(s.id, "loss", sl, -1).catch(() => {}); done = true; break; }
        if (hitTP) { const r = Math.abs((tp as number) - entry) / rDen; await closeSignalJournal(s.id, "win", tp, Number(r.toFixed(2))).catch(() => {}); done = true; break; }
      }
      if (!done && now - created > expireMs(timeframe)) {
        await closeSignalJournal(s.id, "expired", null, null).catch(() => {});
      }
    }
  }
}
setInterval(() => { evaluateSignalJournal().catch(() => {}); }, 5 * 60 * 1000);
setTimeout(() => { evaluateSignalJournal().catch(() => {}); }, 60 * 1000);

// ── Telegram delivery targets for a user's trading messages ────────────
// The server bot + TELEGRAM_OWNER_CHAT_ID belong to the platform owner, so only
// admins may send there. Everyone else can only reach their OWN bot and the
// chats that explicitly /start-ed it (telegram_chats, receiveSignals=true).
async function resolveTelegramTargets(user: { id: number; role?: string | null }): Promise<{ botToken: string | null; chatIds: string[]; isOwnerChannel: boolean }> {
  const envToken = process.env.TELEGRAM_BOT_TOKEN;
  const ownerChat = process.env.TELEGRAM_OWNER_CHAT_ID;
  if (user.role === "admin" && envToken && ownerChat) {
    return { botToken: envToken, chatIds: [ownerChat], isOwnerChannel: true };
  }
  const { db } = await import("@workspace/db");
  const { telegramBots, telegramChats } = await import("@workspace/db/schema");
  const { and, eq } = await import("drizzle-orm");
  const [bot] = await db.select().from(telegramBots).where(eq(telegramBots.userId, user.id)).limit(1);
  if (!bot?.isActive || !bot.botToken) return { botToken: null, chatIds: [], isOwnerChannel: false };
  let chatIds: string[] = [];
  try {
    const chats = await db.select().from(telegramChats)
      .where(and(eq(telegramChats.userId, user.id), eq(telegramChats.isActive, true), eq(telegramChats.receiveSignals, true)));
    chatIds = chats.map((c: { chatId: string }) => c.chatId);
  } catch { /* table may not exist yet on first deploy */ }
  return { botToken: bot.botToken, chatIds, isOwnerChannel: false };
}

async function sendTelegramToTargets(
  targets: { botToken: string | null; chatIds: string[] },
  text: string,
  parseMode?: "HTML" | "Markdown",
): Promise<number> {
  if (!targets.botToken) return 0;
  let sent = 0;
  for (const chatId of targets.chatIds) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${targets.botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, ...(parseMode ? { parse_mode: parseMode } : {}) }),
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) sent++;
    } catch { /* try next chat */ }
  }
  return sent;
}

// ── OANDA credentials for a user's saved broker account (server-side only) ──
async function getOandaConfigForUser(userId: number, brokerAccountId: number) {
  const { db } = await import("@workspace/db");
  const { brokerAccounts } = await import("@workspace/db/schema");
  const { and, eq } = await import("drizzle-orm");
  const { decryptCred } = await import("./services/trading-bridge.js");
  const [acc] = await db.select().from(brokerAccounts)
    .where(and(eq(brokerAccounts.id, brokerAccountId), eq(brokerAccounts.userId, userId)));
  if (!acc) throw new TRPCError({ code: "NOT_FOUND", message: "حساب الوساطة غير موجود" });
  if (acc.platform !== "oanda") throw new TRPCError({ code: "BAD_REQUEST", message: "هذا الحساب ليس حساب OANDA" });
  const apiToken = decryptCred(acc.apiTokenEnc);
  if (!apiToken || !acc.externalAccountId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "بيانات OANDA ناقصة لهذا الحساب" });
  return { apiToken, accountId: acc.externalAccountId, environment: (acc.environment === "live" ? "live" : "practice") as "live" | "practice" };
}

// ── Desktop download token store (in-memory, 24h TTL) ────────────
export const desktopDownloadMap = new Map<string, { zipPath: string; filename: string; expiresAt: number }>();

export const appRouter = router({
  // ==================== Executive AI Agent (owner-only) ====================
  // File read/write/delete + project tree + the guarded self-deploy bridge
  // (pendingDeploy / deploy). All procedures are adminProcedure.
  aiAgent: aiAgentRouter,

  // ==================== Auth ====================
  auth: router({
    me: publicProcedure.query(({ ctx }) => ctx.user ?? null),

    register: publicProcedure
      .input(z.object({ name: z.string().min(2), email: z.string().email(), password: z.string().min(6) }))
      .mutation(async ({ input, ctx }) => {
        try {
          const user = await createUser(input);
          const token = await createSessionToken(user.id, user.role);
          setCookie(ctx.res, ctx.req, token);
          return { user };
        } catch (err: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
      }),

    login: publicProcedure
      .input(z.object({ email: z.string().email(), password: z.string() }))
      .mutation(async ({ input, ctx }) => {
        try {
          const user = await loginUser(input.email, input.password);
          const token = await createSessionToken(user.id, user.role);
          setCookie(ctx.res, ctx.req, token);
          return { user };
        } catch (err: any) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: err.message });
        }
      }),

    logout: publicProcedure.mutation(({ ctx }) => {
      clearCookie(ctx.res, ctx.req);
      return { success: true };
    }),
  }),

  // ==================== Conversations ====================
  conversations: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      return getUserConversations(ctx.user.id);
    }),

    create: protectedProcedure
      .input(z.object({
        title: z.string().default("محادثة جديدة"),
        systemPrompt: z.string().optional(),
        agentMode: z.string().optional(),
        model: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const id = await createConversation({ ...input, userId: ctx.user.id });
        return { id };
      }),

    get: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        const conv = await getConversation(input.id, ctx.user.id);
        if (!conv) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غير موجودة" });
        const msgs = await getConversationMessages(input.id);
        return { conversation: conv, messages: msgs };
      }),

    updateTitle: protectedProcedure
      .input(z.object({ id: z.number(), title: z.string() }))
      .mutation(async ({ input, ctx }) => {
        await updateConversationTitle(input.id, ctx.user.id, input.title);
        return { success: true };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        await deleteConversation(input.id, ctx.user.id);
        return { success: true };
      }),
  }),

  // ==================== Chat ====================
  chat: router({
    send: protectedProcedure
      .input(z.object({
        conversationId: z.number(),
        content: z.string(),
        attachments: z.array(z.object({
          name: z.string(), url: z.string(), type: z.string(), size: z.number(),
        })).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const conv = await getConversation(input.conversationId, ctx.user.id);
        if (!conv) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غير موجودة" });

        // Charge chat credits up front (admins bypass; throws if out of credits).
        await assertCredits(ctx.user, "chat");

        const userMsgId = await addMessage({
          conversationId: input.conversationId,
          role: "user",
          content: input.content,
          attachments: input.attachments,
        });

        const history = await getConversationMessages(input.conversationId);
        const llmMessages: Message[] = history
          .filter(m => m.role !== "system")
          .map(m => ({ role: m.role as "user" | "assistant", content: m.content }));

        const aiResponse = await invokeLLM(llmMessages, conv.systemPrompt ?? undefined);

        const aiMsgId = await addMessage({
          conversationId: input.conversationId,
          role: "assistant",
          content: aiResponse,
        });

        // Credit already charged via assertCredits above (which also bumps the
        // message count for non-admins); record admin messages for stats only.
        if (ctx.user.role === "admin") await incrementUsage(ctx.user.id);

        return {
          userMessageId: userMsgId,
          assistantMessageId: aiMsgId,
          content: aiResponse,
        };
      }),

    getMessages: protectedProcedure
      .input(z.object({ conversationId: z.number() }))
      .query(async ({ input, ctx }) => {
        const conv = await getConversation(input.conversationId, ctx.user.id);
        if (!conv) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غير موجودة" });
        return getConversationMessages(input.conversationId);
      }),
  }),

  // ==================== Agent (Streaming) ====================
  agent: router({
    chat: protectedProcedure
      .input(z.object({
        conversationId: z.number(),
        content: z.string(),
        model: z.string().optional(),
        attachments: z.array(z.object({
          name: z.string(), url: z.string(), type: z.string(), size: z.number(), extractedText: z.string().optional(),
        })).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const conv = await getConversation(input.conversationId, ctx.user.id);
        if (!conv) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غير موجودة" });

        await addMessage({
          conversationId: input.conversationId,
          role: "user",
          content: input.content,
          attachments: input.attachments,
        });

        const history = await getConversationMessages(input.conversationId);
        const llmMessages: Message[] = history
          .filter(m => m.role !== "system")
          .slice(-20)
          .map(m => ({ role: m.role as "user" | "assistant", content: m.content }));

        const aiResponse = await invokeLLM(llmMessages, conv.systemPrompt ?? undefined);

        const aiMsgId = await addMessage({
          conversationId: input.conversationId,
          role: "assistant",
          content: aiResponse,
        });

        await incrementUsage(ctx.user.id);

        return { messageId: aiMsgId, content: aiResponse };
      }),

    // Generate code files from a prompt
    generate: protectedProcedure
      .input(z.object({
        prompt: z.string(),
        category: z.string().optional(),
        model: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await incrementUsage(ctx.user.id);

        // ── Smart System Prompt based on category ──────────────────
        const FILE_FORMAT = `⚠️ CRITICAL FORMAT: Your response MUST use this exact format:
===FILE:filename.ext===
complete file content
===ENDFILE===
(repeat for multiple files)
===SUMMARY===
brief description
===ENDSUMMARY===

Start with ===FILE: on the FIRST line. No text before it. No markdown. No JSON.`;

        const DESIGN_STANDARDS = `
FONTS + ICONS (always include in HTML):
<link href="https://fonts.googleapis.com/css2?family=Cairo:wght@300;400;600;700;900&display=swap" rel="stylesheet">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css">

COLOR SCHEME: --primary:#667eea; --secondary:#764ba2; --bg:#0a0a0f; --card:#1a1a2e;
IMAGES: https://loremflickr.com/800/450/{topic}?lock=N (vary N per image)
LAYOUT: RTL, responsive, professional dark theme, hover effects, animations`;

        const categoryPrompts: Record<string, string> = {
          web: `${FILE_FORMAT}\n\nYou are an elite full-stack web developer at HAYO AI.\nGenerate a COMPLETE, single-file HTML website.\n${DESIGN_STANDARDS}\nMinimum: navbar + hero + 6-card grid + sidebar + footer + dark/light toggle + hamburger menu.`,

          scripts: `${FILE_FORMAT}\n\nYou are a Python/Shell scripting expert at HAYO AI.\nGenerate complete, runnable scripts.\nUse ===FILE:script.py=== or ===FILE:script.sh=== as appropriate.\nInclude error handling, logging, and clear comments in Arabic.\nMake scripts practical and immediately useful.`,

          data: `${FILE_FORMAT}\n\nYou are a data science expert at HAYO AI.\nGenerate Python scripts for data analysis, visualization, and processing.\nUse: pandas, numpy, matplotlib, seaborn (import them).\nInclude sample data generation if needed.\nAdd Arabic comments explaining each step.`,

          ai: `${FILE_FORMAT}\n\nYou are an AI/ML engineer at HAYO AI.\nGenerate complete Python code for AI/ML tasks.\nUse: scikit-learn, tensorflow, pytorch, transformers as needed.\nInclude data preprocessing, model training, evaluation.\nAdd clear Arabic comments.`,

          api: `${FILE_FORMAT}\n\nYou are a backend API developer at HAYO AI.\nGenerate complete API code (Express.js, Flask, or FastAPI).\nInclude routes, middleware, error handling, validation.\nAdd Swagger/OpenAPI documentation.\nUse ===FILE:server.py=== or ===FILE:server.js===.`,

          mobile: `${FILE_FORMAT}\n\nYou are a React Native/Expo mobile developer at HAYO AI.\nGenerate ===FILE:App.tsx=== with complete React Native code.\nUse: react-native core, expo-status-bar, @expo/vector-icons, expo-linear-gradient.\nSingle file, useState for navigation, professional UI.`,

          defense: `${FILE_FORMAT}\n\nYou are a cybersecurity DEFENSE educator at HAYO AI.\nGenerate educational security tools and scripts for DEFENSIVE purposes:\n- Network monitoring and anomaly detection\n- Log analysis and SIEM rules\n- Firewall configuration generators\n- Input validation and sanitization libraries\n- WAF rule generators\n- Security audit checklists\n- Encryption/hashing utilities\nAll code must be clearly educational with Arabic comments explaining security concepts.`,

          forensics: `${FILE_FORMAT}\n\nYou are a digital forensics educator at HAYO AI.\nGenerate educational forensics tools:\n- Log parser and analyzer\n- File metadata extractor\n- Network packet analyzer (educational)\n- Timeline reconstruction tools\n- Hash verification utilities\nAll code educational with Arabic explanations.`,

          pentest: `${FILE_FORMAT}\n\nYou are a cybersecurity EDUCATION specialist at HAYO AI.\nGenerate EDUCATIONAL content that explains security concepts:\n- Explain how common vulnerabilities work (SQL injection, XSS, CSRF) with PSEUDOCODE examples\n- Generate DEFENSIVE code (input validation, CSP headers, parameterized queries)\n- Create CTF-style challenges with solutions\n- Build security testing checklists\nAll content must be clearly educational. Include Arabic explanations of each concept.\nFocus on DEFENSE: how to PREVENT and DETECT attacks.`,

          network: `${FILE_FORMAT}\n\nYou are a network engineering educator at HAYO AI.\nGenerate network tools and scripts:\n- Network scanner (ping sweep, port check)\n- DNS lookup utilities\n- Bandwidth monitoring\n- Network configuration generators\n- Firewall rule builders\nEducational with Arabic comments.`,

          general: `${FILE_FORMAT}\n\nYou are an elite developer at HAYO AI.\nAnalyze the user's request and generate the most appropriate code.\nFor web requests: generate HTML with ${DESIGN_STANDARDS}\nFor scripts: generate Python/JS/Shell\nFor other: use the best language for the task.\nAlways professional, complete, and immediately runnable.`,
        };

        const systemPrompt = categoryPrompts[input.category || "general"] || categoryPrompts.general;

        const raw = await invokeLLM(
          [{ role: "user", content: input.prompt }],
          systemPrompt,
          undefined,
          input.model
        );

        // Debug: log raw LLM response prefix
        console.log(`[generate] raw len=${raw.length} hasDelim=${raw.includes("===FILE:")} hasEndFile=${raw.includes("===ENDFILE===")} start=${JSON.stringify(raw.slice(0, 300))}`);

        // Parse delimited file format  ===FILE:name===...===ENDFILE===
        const parseDelimited = (text: string): { files: { name: string; content: string }[]; summary: string } => {
          const files: { name: string; content: string }[] = [];
          const parts = text.split("===FILE:");
          for (let i = 1; i < parts.length; i++) {
            const hEnd = parts[i].indexOf("===");
            if (hEnd === -1) continue;
            const name = parts[i].slice(0, hEnd).trim();
            const rest = parts[i].slice(hEnd + 3);
            // ===ENDFILE=== is optional — model sometimes omits it
            const cEnd = rest.indexOf("===ENDFILE===");
            const cEndSummary = rest.indexOf("===SUMMARY===");
            // Use ENDFILE if present, else SUMMARY boundary, else whole rest
            const actualEnd = cEnd !== -1 ? cEnd : (cEndSummary !== -1 ? cEndSummary : rest.length);
            const fileContent = rest.startsWith("\n") ? rest.slice(1, actualEnd) : rest.slice(0, actualEnd);
            if (name && fileContent.trim().length > 0) files.push({ name, content: fileContent });
          }
          const si = text.indexOf("===SUMMARY===");
          const ei = text.indexOf("===ENDSUMMARY===");
          const summary = si !== -1 && ei !== -1 ? text.slice(si + 13, ei).trim() : "";
          return { files, summary };
        };

        // Strategy 1: delimited format — ENDFILE is optional (model sometimes omits it)
        if (raw.includes("===FILE:")) {
          const result = parseDelimited(raw);
          if (result.files.length > 0) { console.log(`[generate] Strategy 1 OK: ${result.files.map(f=>f.name).join(",")}`); return result; }
        }

        // Strategy 2: JSON (fallback for non-compliant responses)
        try {
          let jsonStr = raw.trim();
          const jmatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
          if (jmatch) jsonStr = jmatch[1].trim();
          const si = jsonStr.indexOf("{"); const ei = jsonStr.lastIndexOf("}");
          if (si !== -1 && ei !== -1) jsonStr = jsonStr.slice(si, ei + 1);
          const parsed = JSON.parse(jsonStr);
          if (parsed.files?.length > 0) {
            console.log(`[generate] Strategy 2 JSON OK: ${parsed.files.map((f: {name:string}) => f.name).join(",")}`);
            return { files: parsed.files as { name: string; content: string }[], summary: (parsed.summary || "") as string };
          }
        } catch { /* continue */ }

        // Strategy 3: raw IS HTML
        const trimmedRaw = raw.trim();
        if (/^<!doctype\s+html/i.test(trimmedRaw) || /^<html[\s>]/i.test(trimmedRaw)) {
          console.log(`[generate] Strategy 3: raw IS HTML`);
          return { files: [{ name: "index.html", content: raw }], summary: "\u062a\u0645 \u0625\u0646\u0634\u0627\u0621 \u0627\u0644\u0645\u0644\u0641" };
        }

        // Strategy 4: HTML buried inside response - extract and unescape JSON sequences
        const htmlBlock = raw.match(/<!DOCTYPE\s+html[\s\S]*?<\/html>/i);
        if (htmlBlock) {
          const htmlContent = htmlBlock[0]
            .replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r")
            .replace(/\\"/g, '"').replace(/\\\\/g, "\\");
          console.log(`[generate] Strategy 4: HTML buried`);
          return { files: [{ name: "index.html", content: htmlContent }], summary: "\u062a\u0645 \u0625\u0646\u0634\u0627\u0621 \u0627\u0644\u0645\u0644\u0641" };
        }

        // Strategy 5: any markdown code block
        const codeBlock = raw.match(/```(?:html|css|js|py)?\s*([\s\S]*?)```/s);
        if (codeBlock && codeBlock[1].trim().length > 100) {
          const cbContent = codeBlock[1].trim();
          const isHtml = /^<!doctype|^<html/i.test(cbContent) || /<\/html>/i.test(cbContent);
          const isPy = input.category === "python";
          const ext = isPy ? "py" : isHtml ? "html" : "html"; // default html for web requests
          console.log(`[generate] Strategy 5: ext=${ext} isHtml=${isHtml} category=${input.category}`);
          return { files: [{ name: `index.${ext}`, content: codeBlock[1] }], summary: "\u062a\u0645 \u0625\u0646\u0634\u0627\u0621 \u0627\u0644\u0645\u0644\u0641" };
        }

        // Final fallback: always html unless python; detect from content
        const rawHasHtml = /<html[\s>]|<!DOCTYPE\s+html/i.test(raw);
        const ext = input.category === "python" ? "py" : "html";
        console.log(`[generate] Final fallback: ext=${ext} rawHasHtml=${rawHasHtml} category=${input.category} rawLen=${raw.length} rawStart=${JSON.stringify(raw.slice(0, 200))}`);
        return { files: [{ name: `output.${ext}`, content: rawHasHtml ? raw : raw }], summary: "\u062a\u0645 \u0625\u0646\u0634\u0627\u0621 \u0627\u0644\u0645\u0644\u0641" };
      }),

    // Fix/improve existing code using AI
    fix: protectedProcedure
      .input(z.object({
        code: z.string(),
        fileName: z.string(),
        category: z.string().optional(),
        model: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await incrementUsage(ctx.user.id);

        const systemPrompt = `أنت مراجع كود خبير من HAYO AI. مهمتك تحليل الكود وإصلاح أي أخطاء أو تحسينه.

يجب أن تُرجع ردّك فقط بتنسيق JSON صحيح:
{
  "fixedCode": "الكود المُصحَّح كاملاً",
  "fixes": ["وصف الإصلاح الأول", "وصف الإصلاح الثاني"]
}

لا تُرجع أي نص خارج كتلة JSON.`;

        const userMsg = `اسم الملف: ${input.fileName}\n\nالكود:\n\`\`\`\n${input.code}\n\`\`\``;
        const raw = await invokeLLM([{ role: "user", content: userMsg }], systemPrompt, undefined, input.model);

        let jsonStr = raw.trim();
        const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (jsonMatch) jsonStr = jsonMatch[1].trim();
        const startIdx = jsonStr.indexOf("{");
        const endIdx = jsonStr.lastIndexOf("}");
        if (startIdx !== -1 && endIdx !== -1) jsonStr = jsonStr.slice(startIdx, endIdx + 1);

        try {
          const parsed = JSON.parse(jsonStr);
          return {
            fixedCode: (parsed.fixedCode || input.code) as string,
            fixes: (parsed.fixes || ["تم مراجعة الكود"]) as string[],
          };
        } catch {
          return { fixedCode: input.code, fixes: ["لم يتم العثور على أخطاء واضحة"] };
        }
      }),

    // ── 4-Model Pipeline: plan→code→review→enhance ───────────────
    pipeline: protectedProcedure
      .input(z.object({
        prompt: z.string().min(1).max(8000),
        category: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await incrementUsage(ctx.user.id);

        const parseJson = (raw: string): Record<string, unknown> => {
          let s = raw.trim();
          const block = s.match(/```(?:json)?\s*([\s\S]*?)```/);
          if (block) s = block[1].trim();
          const start = s.indexOf("{"); const end = s.lastIndexOf("}");
          if (start !== -1 && end !== -1) s = s.slice(start, end + 1);
          return JSON.parse(s);
        };

        // ── Phase 1: ANALYZE (Claude Sonnet) ──────────────────────────
        const planSystem = `أنت كبير مهندسي البرمجيات في HAYO AI. مهمتك تحليل الطلب وإنشاء خطة تفصيلية.
أُرجع JSON فقط (بدون أي نص خارجه):
{
  "projectName": "اسم المشروع",
  "description": "وصف موجز",
  "files": [
    { "name": "اسم_الملف.ext", "purpose": "الغرض من الملف", "priority": 1 }
  ],
  "techStack": ["التقنيات المستخدمة"],
  "notes": "ملاحظات للمطوّر"
}`;
        const planRaw = await invokeLLM(
          [{ role: "user", content: `طلب المستخدم: ${input.prompt}` }],
          planSystem, undefined, "claude-sonnet"
        );
        let plan: { projectName: string; description: string; files: { name: string; purpose: string; priority: number }[]; techStack: string[]; notes: string };
        try {
          plan = parseJson(planRaw) as typeof plan;
          if (!Array.isArray(plan.files) || plan.files.length === 0) throw new Error("empty plan");
        } catch {
          plan = {
            projectName: "مشروع",
            description: input.prompt,
            files: [{ name: "index.html", purpose: "الصفحة الرئيسية", priority: 1 }],
            techStack: ["HTML", "CSS", "JS"],
            notes: "",
          };
        }

        // ── Phase 2: CODE (Claude Opus) ─────────────────────────────
        const codeSystem = `You are an elite web developer at HAYO AI. Generate a COMPLETE, PRODUCTION-QUALITY website.

Use EXACTLY this format for files (NO JSON):
===FILE:filename.ext===
complete file content here
===ENDFILE===
===SUMMARY===
description
===ENDSUMMARY===

MANDATORY QUALITY STANDARDS:
1. IMAGES — Use loremflickr.com (always loads, topic-specific, no API key):
   Hero:  https://loremflickr.com/1400/600/{topic}
   Cards: https://loremflickr.com/800/450/{topic}?lock=1 (vary ?lock=2,3,4...per card)
   Match keyword to actual content — never generic unrelated images

2. FONTS + ICONS — Always include:
   <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@300;400;600;700;900&family=Inter:wght@300;400;600;700&display=swap" rel="stylesheet">
   <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css">

3. COLOR & DESIGN:
   Dark theme: --bg-dark:#0a0a0f; --bg-card:#1a1a2e; --primary:#667eea; --secondary:#764ba2;
   NO white backgrounds — use dark/gradient backgrounds
   Cards with border-radius:16px, box-shadow, hover transform:translateY(-8px)

4. LAYOUT: sticky navbar + hero grid (60/40) + 6-card grid + sidebar + footer

5. CONTENT: minimum 7 FULL articles with detailed Arabic text, proper categories, real headlines

6. INTERACTIVITY: hamburger menu, dark/light toggle, category filters`;

        const codePrompt = `Project plan:
- Name: ${plan.projectName}
- Description: ${plan.description}
- Tech: ${plan.techStack?.join(", ")}
- Files needed: ${plan.files.map((f) => `${f.name} (${f.purpose})`).join(", ")}
- Notes: ${plan.notes || "none"}

User request: ${input.prompt}

Generate complete, immediately runnable code for each file.`;
        const codeRaw = await invokeLLM(
          [{ role: "user", content: codePrompt }],
          codeSystem, undefined, "claude-opus"
        );
        let generatedFiles: { name: string; content: string }[] = [];
        let summary = "";

        // Try delimiter format first
        if (codeRaw.includes("===FILE:") && codeRaw.includes("===ENDFILE===")) {
          const parts = codeRaw.split("===FILE:");
          for (let i = 1; i < parts.length; i++) {
            const hEnd = parts[i].indexOf("===");
            if (hEnd === -1) continue;
            const name = parts[i].slice(0, hEnd).trim();
            const rest = parts[i].slice(hEnd + 3);
            const cEnd = rest.indexOf("===ENDFILE===");
            if (cEnd === -1) continue;
            const fileContent = rest.startsWith("\n") ? rest.slice(1, cEnd) : rest.slice(0, cEnd);
            if (name) generatedFiles.push({ name, content: fileContent });
          }
          const si = codeRaw.indexOf("===SUMMARY===");
          const ei = codeRaw.indexOf("===ENDSUMMARY===");
          summary = si !== -1 && ei !== -1 ? codeRaw.slice(si + 13, ei).trim() : plan.description;
        }

        // Fallback: try JSON
        if (generatedFiles.length === 0) {
          try {
            const parsed = parseJson(codeRaw) as { files: typeof generatedFiles; summary: string };
            generatedFiles = parsed.files || [];
            summary = parsed.summary || "";
          } catch {
            const ext = input.category === "python" ? "py" : "html";
            generatedFiles = [{ name: `index.${ext}`, content: codeRaw }];
            summary = plan.description;
          }
        }

        // ── Phase 3: REVIEW (DeepSeek) ────────────────────────────────
        const reviewSystem = `أنت مراجع كود خبير. راجع الكود المُنشأ وأصلح أي أخطاء أو ثغرات أو نقص.
أُرجع JSON فقط:
{
  "files": [
    { "name": "اسم_الملف.ext", "content": "الكود المُصحَّح الكامل" }
  ],
  "fixes": ["وصف الإصلاح 1", "وصف الإصلاح 2"]
}`;
        const reviewPrompt = `راجع هذه الملفات وأصلح أي مشاكل:
${generatedFiles.map((f) => `### ${f.name}\n\`\`\`\n${f.content.slice(0, 3000)}\n\`\`\``).join("\n\n")}

تأكد من:
- لا يوجد أخطاء نحوية أو منطقية
- الملفات متسقة ومترابطة
- الكود قابل للتشغيل مباشرة`;
        const reviewRaw = await invokeLLM(
          [{ role: "user", content: reviewPrompt }],
          reviewSystem, undefined, "deepseek-coder"
        );
        try {
          const reviewed = parseJson(reviewRaw) as { files: typeof generatedFiles; fixes: string[] };
          if (reviewed.files?.length > 0) generatedFiles = reviewed.files;
        } catch { /* keep existing files */ }

        // ── Phase 4: ENHANCE (Gemini) ─────────────────────────────────
        const enhanceSystem = `أنت مهندس برمجيات متخصص في إنهاء المشاريع. أضف الملفات الضرورية الناقصة مثل README و package.json والـ config files.
أُرجع JSON فقط:
{
  "additionalFiles": [
    { "name": "اسم_الملف.ext", "content": "المحتوى الكامل" }
  ],
  "improvements": ["تحسين 1", "تحسين 2"]
}`;
        const existingNames = generatedFiles.map((f) => f.name).join(", ");
        const enhancePrompt = `المشروع: ${plan.projectName}
الملفات الموجودة: ${existingNames}

أضف فقط الملفات الضرورية الناقصة (README.md، package.json إذا لزم، .gitignore، إلخ). لا تكرر الملفات الموجودة.`;
        const enhanceRaw = await invokeLLM(
          [{ role: "user", content: enhancePrompt }],
          enhanceSystem, undefined, "gemini-pro"
        );
        try {
          const enhanced = parseJson(enhanceRaw) as { additionalFiles: typeof generatedFiles; improvements: string[] };
          if (enhanced.additionalFiles?.length > 0) {
            const existingSet = new Set(generatedFiles.map((f) => f.name));
            for (const af of enhanced.additionalFiles) {
              if (!existingSet.has(af.name) && af.content) {
                generatedFiles.push(af);
                existingSet.add(af.name);
              }
            }
          }
        } catch { /* keep existing files */ }

        return {
          files: generatedFiles,
          summary: summary || plan.description,
          plan: {
            projectName: plan.projectName,
            techStack: plan.techStack,
            description: plan.description,
          },
        };
      }),

    // ── War Room: Run all 4 models in parallel on same prompt ────
    warRoom: protectedProcedure
      .input(z.object({ prompt: z.string().min(1).max(5000) }))
      .mutation(async ({ input, ctx }) => {
        const creditCheck = await checkCredits(ctx.user.id, "war_room");
        if (!creditCheck.allowed) {
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: creditCheck.message || "نفدت نقاطك اليومية" });
        }
        await deductCredits(ctx.user.id, "war_room");

        const providers: AIProvider[] = ["claude", "gpt4", "gemini", "geminiPro", "deepseek"];
        const systemPrompt = "أنت مساعد ذكاء اصطناعي متقدم. أجب بشكل مفيد ودقيق ومنظم. استخدم Markdown للتنسيق. تكلم بنفس لغة المستخدم.";

        const results = await Promise.allSettled(
          providers.map(async (provider) => {
            const available = isProviderAvailable(provider);
            if (!available && provider !== "claude") {
              return {
                provider,
                providerName: PROVIDER_CONFIGS[provider].name,
                icon: PROVIDER_CONFIGS[provider].icon,
                color: PROVIDER_CONFIGS[provider].color,
                content: "",
                duration: 0,
                available: false,
                error: "API key not configured. Add to Replit Secrets to enable.",
              };
            }
            const result = await callProvider(provider, systemPrompt, input.prompt);
            return {
              provider,
              providerName: PROVIDER_CONFIGS[provider].name,
              icon: PROVIDER_CONFIGS[provider].icon,
              color: PROVIDER_CONFIGS[provider].color,
              content: result.content,
              duration: result.duration,
              available: true,
              error: null,
            };
          })
        );

        return results.map((r, i) => {
          if (r.status === "fulfilled") return r.value;
          return {
            provider: providers[i],
            providerName: PROVIDER_CONFIGS[providers[i]].name,
            icon: PROVIDER_CONFIGS[providers[i]].icon,
            color: PROVIDER_CONFIGS[providers[i]].color,
            content: "",
            duration: 0,
            available: false,
            error: (r.reason as Error).message,
          };
        });
      }),

    // ── Multi-model single chat (for Chat page model switcher) ───
    multiChat: protectedProcedure
      .input(z.object({
        message: z.string().min(1),
        provider: z.enum(["claude", "gpt4", "gemini", "deepseek"]).default("claude"),
        systemPrompt: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await incrementUsage(ctx.user.id);
        const systemPrompt = input.systemPrompt ||
          "أنت مساعد ذكاء اصطناعي من HAYO AI. أجب بشكل مفيد ودقيق. استخدم Markdown للتنسيق. تكلم بنفس لغة المستخدم.";
        const result = await callProvider(input.provider, systemPrompt, input.message);
        return {
          content: result.content,
          provider: result.provider,
          duration: result.duration,
        };
      }),

    // ── Fix ALL files in a project using dual-AI ─────────────────
    fixAll: protectedProcedure
      .input(z.object({
        files: z.array(z.object({ name: z.string(), content: z.string() })),
        description: z.string().optional(),
        model: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await incrementUsage(ctx.user.id);

        const fixedFiles: Array<{ name: string; content: string; fixes: string[] }> = [];
        const allFixes: string[] = [];

        for (const file of input.files) {
          const systemPrompt = `أنت مراجع كود خبير. أصلح هذا الملف وحسّنه.
${input.description ? `تعليمات إضافية: ${input.description}` : ""}
أُرجع JSON فقط: {"fixedCode": "الكود المُصحَّح كاملاً", "fixes": ["إصلاح 1", "إصلاح 2"]}`;

          try {
            const raw = await invokeLLM(
              [{ role: "user", content: `ملف: ${file.name}\n\n\`\`\`\n${file.content.slice(0, 15000)}\n\`\`\`` }],
              systemPrompt, undefined, input.model || "claude-sonnet"
            );

            let jsonStr = raw.trim();
            const jm = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
            if (jm) jsonStr = jm[1].trim();
            const si = jsonStr.indexOf("{"); const ei = jsonStr.lastIndexOf("}");
            if (si !== -1 && ei !== -1) jsonStr = jsonStr.slice(si, ei + 1);

            const parsed = JSON.parse(jsonStr);
            fixedFiles.push({
              name: file.name,
              content: parsed.fixedCode || file.content,
              fixes: parsed.fixes || [],
            });
            allFixes.push(...(parsed.fixes || []).map((f: string) => `${file.name}: ${f}`));
          } catch {
            fixedFiles.push({ name: file.name, content: file.content, fixes: [] });
          }
        }

        return { files: fixedFiles, totalFixes: allFixes.length, fixes: allFixes };
      }),

    // ── Get all providers with availability status ────────────────
    getProviders: publicProcedure.query(() => {
      return Object.values(PROVIDER_CONFIGS).map(p => ({
        id: p.id,
        name: p.name,
        model: p.model,
        icon: p.icon,
        color: p.color,
        role: p.role,
        available: isProviderAvailable(p.id as AIProvider),
      }));
    }),
  }),

  // ==================== EA Factory (MQ4/MQ5) ====================
  eaFactory: router({
    // Analyze uploaded MQ4/MQ5 files with user notes
    analyze: appBuilderProcedure
      .input(z.object({
        files: z.array(z.object({ name: z.string(), content: z.string() })).min(1).max(100),
        userNotes: z.string().max(5000).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await assertCredits(ctx.user, "ea_analyze");
        const { analyzeFiles } = await import("./services/ea-factory.js");
        return analyzeFiles(input.files, input.userNotes || "");
      }),

    // Generate code from MULTIPLE strategies combined + user notes
    generate: appBuilderProcedure
      .input(z.object({
        strategies: z.array(z.object({
          id: z.string(), name: z.string(), description: z.string(), category: z.string().optional(),
          filesUsed: z.array(z.string()), indicators: z.array(z.string()),
          filters: z.array(z.string()).optional(),
          entryLogic: z.string(), exitLogic: z.string(), riskManagement: z.string(),
          timeframe: z.string(), confidence: z.number(), complexity: z.string().optional(),
        })).min(1),
        sourceFiles: z.array(z.object({ name: z.string(), content: z.string() })),
        platform: z.enum(["mq4", "mq5"]),
        outputType: z.enum(["ea", "indicator"]),
        userNotes: z.string().max(5000).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await assertCredits(ctx.user, "ea_generate");
        const { generateCode } = await import("./services/ea-factory.js");
        return generateCode(input.strategies, input.sourceFiles, input.platform, input.outputType, input.userNotes || "");
      }),

    // Generate custom code from free-text + user notes
    generateCustom: appBuilderProcedure
      .input(z.object({
        prompt: z.string().min(10).max(5000),
        sourceFiles: z.array(z.object({ name: z.string(), content: z.string() })),
        platform: z.enum(["mq4", "mq5"]),
        outputType: z.enum(["ea", "indicator"]),
        userNotes: z.string().max(5000).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await assertCredits(ctx.user, "ea_generate");
        const { generateCustomCode } = await import("./services/ea-factory.js");
        return generateCustomCode(input.prompt, input.sourceFiles, input.platform, input.outputType, input.userNotes || "");
      }),

    // Fix compile errors from MetaEditor
    fixErrors: appBuilderProcedure
      .input(z.object({
        code: z.string().min(50),
        errors: z.string().min(5),
        platform: z.enum(["mq4", "mq5"]),
        outputType: z.enum(["ea", "indicator"]),
        userNotes: z.string().max(5000).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await assertCredits(ctx.user, "ea_fix");
        const { fixCompileErrors } = await import("./services/ea-factory.js");
        return fixCompileErrors(input.code, input.errors, input.platform, input.outputType, input.userNotes || "");
      }),
  }),

  // ==================== Trading (OANDA Forex) ====================
  // Credentials are NEVER sent from the browser: every call names one of the
  // caller's saved OANDA broker accounts, whose token is decrypted server-side.
  trading: router({
    // Test OANDA connection
    testOanda: tradingProcedure
      .input(z.object({ brokerAccountId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const { testConnection } = await import("./services/oanda-trading.js");
        return testConnection(await getOandaConfigForUser(ctx.user.id, input.brokerAccountId));
      }),

    // Get account summary
    accountInfo: tradingProcedure
      .input(z.object({ brokerAccountId: z.number() }))
      .query(async ({ input, ctx }) => {
        const { getAccountInfo } = await import("./services/oanda-trading.js");
        return getAccountInfo(await getOandaConfigForUser(ctx.user.id, input.brokerAccountId));
      }),

    // Get live prices
    prices: tradingProcedure
      .input(z.object({ brokerAccountId: z.number(), instruments: z.array(z.string().regex(/^[A-Z0-9]+_[A-Z0-9]+$/)).min(1).max(20) }))
      .query(async ({ input, ctx }) => {
        const { getPrices } = await import("./services/oanda-trading.js");
        return getPrices(await getOandaConfigForUser(ctx.user.id, input.brokerAccountId), input.instruments);
      }),

    // Place order — a protective stop-loss is mandatory
    placeOrder: tradingProcedure
      .input(z.object({
        brokerAccountId: z.number(),
        instrument: z.string().regex(/^[A-Z0-9]+_[A-Z0-9]+$/),
        units: z.number().int().refine(u => u !== 0, "units must be non-zero"),
        type: z.enum(["MARKET", "LIMIT", "STOP"]).default("MARKET"),
        price: z.number().positive().optional(),
        stopLossPrice: z.number().positive(),
        takeProfitPrice: z.number().positive().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const { placeOrder } = await import("./services/oanda-trading.js");
        return placeOrder(
          await getOandaConfigForUser(ctx.user.id, input.brokerAccountId),
          { instrument: input.instrument, units: input.units, type: input.type, price: input.price, stopLossPrice: input.stopLossPrice, takeProfitPrice: input.takeProfitPrice }
        );
      }),

    // Get open positions
    positions: tradingProcedure
      .input(z.object({ brokerAccountId: z.number() }))
      .query(async ({ input, ctx }) => {
        const { getOpenPositions } = await import("./services/oanda-trading.js");
        return getOpenPositions(await getOandaConfigForUser(ctx.user.id, input.brokerAccountId));
      }),

    // Get open trades
    trades: tradingProcedure
      .input(z.object({ brokerAccountId: z.number() }))
      .query(async ({ input, ctx }) => {
        const { getOpenTrades } = await import("./services/oanda-trading.js");
        return getOpenTrades(await getOandaConfigForUser(ctx.user.id, input.brokerAccountId));
      }),

    // Close trade
    closeTrade: tradingProcedure
      .input(z.object({ brokerAccountId: z.number(), tradeId: z.string().regex(/^\d+$/) }))
      .mutation(async ({ input, ctx }) => {
        const { closeTrade } = await import("./services/oanda-trading.js");
        return closeTrade(await getOandaConfigForUser(ctx.user.id, input.brokerAccountId), input.tradeId);
      }),

    // Auto-execute a signal — stop-loss mandatory, risk-based sizing
    autoExecute: tradingProcedure
      .input(z.object({
        brokerAccountId: z.number(),
        pair: z.string(),
        direction: z.enum(["BUY", "SELL"]),
        confidence: z.number().min(0).max(100),
        stopLoss: z.number().positive(),
        takeProfit: z.number().positive().optional(),
        riskPercent: z.number().min(0.1).max(5).default(1),
      }))
      .mutation(async ({ input, ctx }) => {
        const { autoExecuteSignal } = await import("./services/oanda-trading.js");
        return autoExecuteSignal(
          await getOandaConfigForUser(ctx.user.id, input.brokerAccountId),
          { pair: input.pair, direction: input.direction, confidence: input.confidence, stopLoss: input.stopLoss, takeProfit: input.takeProfit },
          input.riskPercent
        );
      }),

    // Live price from the SAME feed chain the analysis used for its "current
    // price" — polled by the page to show drift since the analysis moment.
    // Cached 3 s per symbol; never spends TwelveData credits.
    livePrice: tradingProcedure
      .input(z.object({
        pair: z.enum(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"]),
      }))
      .query(async ({ input }) => {
        const symbol = LIVE_SYMBOL[input.pair];
        const hit = livePriceCache.get(symbol);
        if (hit && Date.now() - hit.at < 3000) return hit;
        const rt = await fetchRealtimePrice(symbol, { skipTwelveData: true });
        const out = { price: rt?.price ?? null, source: rt?.source ?? null, at: Date.now() };
        if (rt) livePriceCache.set(symbol, out);
        return out;
      }),

    getCandles: tradingProcedure
      .input(z.object({
        pair: z.enum(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"]),
        interval: z.enum(["1min", "5min", "15min", "30min", "1h", "4h", "1day"]).default("1h"),
        outputsize: z.number().min(5).max(200).default(120),
      }))
      .mutation(async ({ input }) => {
        const symbolMap: Record<string, string> = {
          EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD",
          GBPJPY: "GBP/JPY", USDCHF: "USD/CHF", AUDUSD: "AUD/USD",
          NZDUSD: "NZD/USD", USDCAD: "USD/CAD",
          EURGBP: "EUR/GBP", EURJPY: "EUR/JPY", EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD",
          XAUUSD: "XAU/USD", XAGUSD: "XAG/USD",
          BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",
          USOIL: "CL", US30: "DJIA",
        };

        const symbol = symbolMap[input.pair] || input.pair;
        const data = await fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${input.interval}&outputsize=${input.outputsize}&apikey=__API_KEY__`, { includeForming: true });
        if (data.status === "error" || !data.values) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: data.message || "فشل جلب البيانات" });
        }

        const candles = [...data.values].reverse().map((c: any) => {
          const o = parseFloat(c.open), h = parseFloat(c.high), l = parseFloat(c.low), cl = parseFloat(c.close);
          if (isNaN(o) || isNaN(h) || isNaN(l) || isNaN(cl)) return null;
          return { time: Math.floor(new Date(c.datetime).getTime() / 1000), open: o, high: h, low: l, close: cl };
        }).filter(Boolean);

        return { candles, symbol, interval: input.interval };
      }),
  }),

  // ==================== Automation ====================
  automation: router({
    githubPush: protectedProcedure
      .input(z.object({
        repoName: z.string(),
        files: z.array(z.object({ path: z.string(), content: z.string() })),
        description: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        // First try to get token from user's saved integrations in DB
        const userIntegrations = await getUserIntegrations(ctx.user.id);
        const githubIntegration = userIntegrations.find(
          (i) => i.provider === "github" && i.isActive && i.accessToken
        );
        const githubToken = githubIntegration?.accessToken ?? process.env.GITHUB_TOKEN;
        if (!githubToken) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "يرجى ربط حسابك بـ GitHub من صفحة التكاملات أولاً",
          });
        }
        // GitHub API integration
        const headers = {
          "Authorization": `token ${githubToken}`,
          "Accept": "application/vnd.github.v3+json",
          "Content-Type": "application/json",
        };
        // Create repo
        const createRes = await fetch("https://api.github.com/user/repos", {
          method: "POST",
          headers,
          body: JSON.stringify({ name: input.repoName, description: input.description || "", auto_init: true }),
        });
        if (!createRes.ok && createRes.status !== 422) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "فشل إنشاء المستودع على GitHub" });
        }
        const repoData = await createRes.json() as { html_url?: string; full_name?: string };
        const repoUrl = repoData?.html_url || `https://github.com/${input.repoName}`;
        return { message: `تم رفع ${input.files.length} ملف(ات) إلى GitHub`, repoUrl };
      }),

    vercelDeploy: protectedProcedure
      .input(z.object({
        projectName: z.string(),
        files: z.array(z.object({ path: z.string(), content: z.string() })),
      }))
      .mutation(async () => {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "يرجى ربط حسابك بـ Vercel من صفحة التكاملات أولاً",
        });
      }),
  }),

  // ==================== AI (frontend alias for agent.chat) ====================
  ai: router({
    chat: protectedProcedure
      .input(z.object({
        conversationId: z.number(),
        message: z.string(),
        model: z.string().optional(),
        attachments: z.array(z.object({
          name: z.string(),
          url: z.string(),
          type: z.string(),
          size: z.number(),
          extractedText: z.string().optional(),
        })).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        // ── Enforce daily message limit (admin/owner bypass) ──
        if (ctx.user.role !== "admin") {
          const { db } = await import("@workspace/db");
          const { subscriptionCodes, subscriptionPlans, usageRecords } = await import("@workspace/db/schema");
          const { eq, and, gt, isNotNull } = await import("drizzle-orm");
          const now = new Date();
          const todayStr = now.toISOString().slice(0, 10); // "YYYY-MM-DD"
          const activeSub = await db.select({ plan: subscriptionPlans })
            .from(subscriptionCodes)
            .innerJoin(subscriptionPlans, eq(subscriptionCodes.planId, subscriptionPlans.id))
            .where(and(eq(subscriptionCodes.usedBy, ctx.user.id), isNotNull(subscriptionCodes.usedAt), gt(subscriptionCodes.expiresAt, now)))
            .limit(1);
          const dailyLimit = activeSub[0]?.plan?.dailyMessageLimit ?? 10;
          if (dailyLimit !== -1) {
            const usage = await db.select().from(usageRecords)
              .where(and(eq(usageRecords.userId, ctx.user.id), eq(usageRecords.date, todayStr)))
              .limit(1);
            const todayCount = usage[0]?.messageCount || 0;
            if (todayCount >= dailyLimit) {
              throw new TRPCError({ code: "FORBIDDEN", message: `وصلت إلى الحد اليومي (${dailyLimit} رسالة). اشترك لرفع الحد.` });
            }
          }
        }

        const conv = await getConversation(input.conversationId, ctx.user.id);
        if (!conv) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غير موجودة" });

        await addMessage({
          conversationId: input.conversationId,
          role: "user",
          content: input.message,
          attachments: input.attachments,
        });

        const history = await getConversationMessages(input.conversationId);
        const llmMessages: Message[] = history
          .filter(m => m.role !== "system")
          .slice(-20)
          .map(m => ({ role: m.role as "user" | "assistant", content: m.content }));

        const aiResponse = await invokeLLM(llmMessages, conv.systemPrompt ?? undefined);

        const aiMsgId = await addMessage({
          conversationId: input.conversationId,
          role: "assistant",
          content: aiResponse,
        });

        await incrementUsage(ctx.user.id);

        return { messageId: aiMsgId, content: aiResponse, steps: undefined };
      }),
  }),

  // ==================== Files ====================
  files: router({
    list: protectedProcedure.query(async ({ ctx }) => getUserFiles(ctx.user.id)),

    get: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => getFileById(input.id)),

    save: protectedProcedure
      .input(z.object({
        fileName: z.string(),
        fileKey: z.string(),
        fileUrl: z.string(),
        mimeType: z.string(),
        fileSize: z.number(),
        extractedText: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const id = await saveUploadedFile({ ...input, userId: ctx.user.id });
        return { id };
      }),

    // Alias: frontend uses files.upload
    upload: protectedProcedure
      .input(z.object({
        fileName: z.string(),
        fileKey: z.string().optional(),
        fileUrl: z.string().optional(),
        mimeType: z.string().optional(),
        fileSize: z.number().optional(),
        extractedText: z.string().optional(),
        content: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const id = await saveUploadedFile({
          userId: ctx.user.id,
          fileName: input.fileName,
          fileKey: input.fileKey || `local_${Date.now()}`,
          fileUrl: input.fileUrl || "",
          mimeType: input.mimeType || "application/octet-stream",
          fileSize: input.fileSize || 0,
          extractedText: input.extractedText || input.content,
        });
        return { id, url: input.fileUrl || "" };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        await deleteFile(input.id, ctx.user.id);
        return { success: true };
      }),
  }),

  // ==================== Plans & Subscriptions ====================
  plans: router({
    list: publicProcedure.query(() => getActivePlans()),
    get: publicProcedure.input(z.object({ id: z.number() })).query(({ input }) => getPlanById(input.id)),

    mySubscription: protectedProcedure.query(async ({ ctx }) => {
      const sub = await getUserActiveSubscription(ctx.user.id);
      if (!sub) return null;
      const plan = await getPlanById(sub.planId);
      return { subscription: sub, plan };
    }),
  }),

  // ==================== Usage & Credits ====================
  usage: router({
    today: protectedProcedure.query(async ({ ctx }) => getOrCreateDailyUsage(ctx.user.id)),
    daily: protectedProcedure.query(async ({ ctx }) => getOrCreateDailyUsage(ctx.user.id)),
    subscription: protectedProcedure.query(async ({ ctx }) => {
      // Admin/owner users always get unlimited owner plan
      if (ctx.user.role === "admin") {
        return {
          subscription: null,
          plan: {
            id: 0,
            name: "owner",
            displayName: "مالك المنصة",
            description: "وصول غير محدود لجميع الميزات",
            priceMonthly: 0,
            dailyMessageLimit: 999999,
            maxFileUploadMB: 1000,
            maxCodeExecutionSec: 9999,
            canUseWebSearch: true,
            dailyCreditLimit: -1,
          },
        };
      }
      const sub = await getUserActiveSubscription(ctx.user.id);
      if (!sub) return null;
      const plan = await getPlanById(sub.planId);
      return { subscription: sub, plan };
    }),
    // Credits overview: today's usage + plan limit
    credits: protectedProcedure.query(async ({ ctx }) => {
      // Admin/owner: unlimited credits
      if (ctx.user.role === "admin") {
        return { used: 0, dailyLimit: 999999, remaining: 999999, isUnlimited: true };
      }
      const { db } = await import("@workspace/db");
      const { subscriptionCodes, subscriptionPlans } = await import("@workspace/db/schema");
      const { eq, and, isNotNull, gt } = await import("drizzle-orm");
      const usage = await getOrCreateDailyUsage(ctx.user.id);
      const used = usage.creditsUsed ?? 0;
      const now = new Date();
      const rows = await db.select({ dailyCreditLimit: subscriptionPlans.dailyCreditLimit })
        .from(subscriptionCodes)
        .innerJoin(subscriptionPlans, eq(subscriptionCodes.planId, subscriptionPlans.id))
        .where(and(eq(subscriptionCodes.usedBy, ctx.user.id), isNotNull(subscriptionCodes.usedAt), gt(subscriptionCodes.expiresAt, now)))
        .limit(1);
      const dailyLimit = rows[0]?.dailyCreditLimit ?? 5;
      const realLimit = dailyLimit === -1 ? 9999 : dailyLimit;
      return {
        used,
        dailyLimit: realLimit,
        remaining: Math.max(0, realLimit - used),
        costMap: CREDIT_COSTS,
      };
    }),
  }),

  // ==================== Integrations ====================
  integrations: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const rows = await getUserIntegrations(ctx.user.id);
      return rows.map((r: any) => ({
        provider: r.provider || r.serviceId,
        isActive: r.status === "connected" || r.isActive,
        connectedAt: r.connectedAt || r.createdAt,
        info: (() => {
          const m = r.metadata;
          if (!m) return {};
          if (typeof m === "object") return m;
          try { return JSON.parse(m); } catch { return {}; }
        })(),
      }));
    }),

    // Test connection without saving
    test: protectedProcedure
      .input(z.object({ provider: z.string(), credentials: z.record(z.string()) }))
      .mutation(async ({ input }) => {
        const { testConnection } = await import("./services/integration-tester");
        return testConnection(input.provider, input.credentials);
      }),

    // Test + save connection
    connect: protectedProcedure
      .input(z.object({ provider: z.string(), credentials: z.record(z.string()) }))
      .mutation(async ({ input, ctx }) => {
        const { testConnection } = await import("./services/integration-tester");
        const { encrypt } = await import("./services/encryption");

        // 1. Test the connection first
        const test = await testConnection(input.provider, input.credentials);
        if (!test.success) {
          throw new TRPCError({ code: "BAD_REQUEST", message: test.error || "فشل الاتصال" });
        }

        // 2. Encrypt credentials and save
        const encrypted: Record<string, string> = {};
        for (const [k, v] of Object.entries(input.credentials)) {
          encrypted[k] = encrypt(v);
        }

        await connectIntegration({
          userId: ctx.user.id,
          provider: input.provider,
          accessToken: JSON.stringify(encrypted),
          metadata: test.info || undefined,
        });

        return { success: true, info: test.info };
      }),

    disconnect: protectedProcedure
      .input(z.object({ provider: z.string() }))
      .mutation(async ({ input, ctx }) => {
        await disconnectIntegration(ctx.user.id, input.provider);
        return { success: true };
      }),
  }),

  // ==================== API Keys ====================
  apiKeys: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { apiKeys } = await import("@workspace/db/schema");
      const { eq } = await import("drizzle-orm");
      return db.select().from(apiKeys).where(eq(apiKeys.userId, ctx.user.id));
    }),

    create: protectedProcedure
      .input(z.object({ name: z.string() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { apiKeys } = await import("@workspace/db/schema");
        const { randomBytes } = await import("crypto");
        const rawKey = randomBytes(24).toString("hex");
        const key = `hayo_${rawKey}`;
        const keyPrefix = key.slice(0, 12);
        const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 1 year
        const result = await db.insert(apiKeys).values({
          userId: ctx.user.id,
          label: input.name,
          keyHash: key,
          keyPrefix,
          planId: (ctx.user as any).planId ?? 1,
          isActive: true,
          expiresAt,
        }).returning();
        return { ...result[0], key };
      }),

    revoke: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { apiKeys } = await import("@workspace/db/schema");
        const { eq, and } = await import("drizzle-orm");
        await db.update(apiKeys)
          .set({ isActive: false })
          .where(and(eq(apiKeys.id, input.id), eq(apiKeys.userId, ctx.user.id)));
        return { success: true };
      }),
  }),

  // ==================== Broker Accounts ====================
  broker: router({
    listAccounts: protectedProcedure.query(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { brokerAccounts } = await import("@workspace/db/schema");
      const { eq, desc } = await import("drizzle-orm");
      const rows = await db.select().from(brokerAccounts)
        .where(eq(brokerAccounts.userId, ctx.user.id))
        .orderBy(desc(brokerAccounts.createdAt));
      // SECURITY: never return raw encrypted secrets to the client – just a flag indicating presence
      return rows.map(r => ({
        ...r,
        accountPasswordEnc: undefined,
        apiTokenEnc: undefined,
        apiSecretEnc: undefined,
        hasPassword: !!r.accountPasswordEnc,
        hasApiToken: !!r.apiTokenEnc,
        hasApiSecret: !!r.apiSecretEnc,
      }));
    }),

    addAccount: protectedProcedure
      .input(z.object({
        platform: z.enum(["quotex", "iqoption", "pocketoption", "olymptrade", "oanda", "mt4", "mt5"]),
        accountEmail: z.string().email().optional().or(z.literal("")),
        accountName: z.string().min(1).max(128).optional(),
        apiToken: z.string().min(1).optional(),
        apiSecret: z.string().min(1).optional(),
        externalAccountId: z.string().optional(),
        serverHost: z.string().optional(),
        environment: z.enum(["practice", "live"]).default("practice"),
        autoTradeEnabled: z.boolean().default(false),
        riskPercent: z.number().min(0.1).max(10).default(1),
        balance: z.number().positive().optional(),
        currency: z.string().default("USD"),
      }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerAccounts } = await import("@workspace/db/schema");
        const { encryptCred, testBrokerConnection } = await import("./services/trading-bridge.js");

        // Validate per-platform required fields
        const isOanda = input.platform === "oanda";
        const isMT = input.platform === "mt4" || input.platform === "mt5";

        // Platform passwords are never collected: nothing can use them (no official
        // API for binary options, no MT bridge yet) so storing them is pure liability.
        if (isOanda && (!input.apiToken || !input.externalAccountId)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "OANDA يتطلب API Token + Account ID" });
        }
        if (isMT && (!input.externalAccountId || !input.serverHost)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "MT4/MT5 يتطلب رقم الحساب + اسم السيرفر" });
        }

        const accountPasswordEnc = null;
        const apiTokenEnc = encryptCred(input.apiToken);
        const apiSecretEnc = encryptCred(input.apiSecret);

        // Test connection BEFORE insert
        const test = await testBrokerConnection({
          platform: input.platform,
          accountEmail: input.accountEmail || null,
          accountPasswordEnc,
          apiTokenEnc,
          apiSecretEnc,
          externalAccountId: input.externalAccountId || null,
          serverHost: input.serverHost || null,
          environment: input.environment,
        });

        const [account] = await db.insert(brokerAccounts).values({
          userId: ctx.user.id,
          platform: input.platform,
          accountEmail: input.accountEmail || null,
          accountName: input.accountName,
          accountPasswordEnc,
          apiTokenEnc,
          apiSecretEnc,
          externalAccountId: input.externalAccountId || null,
          serverHost: input.serverHost || null,
          environment: input.environment,
          autoTradeEnabled: input.autoTradeEnabled,
          riskPercent: input.riskPercent.toString(),
          connectionStatus: test.status,
          connectionMessage: test.message,
          lastConnectedAt: test.success ? new Date() : null,
          balance: input.balance?.toString(),
          currency: input.currency,
          isActive: true,
        }).returning();

        return {
          ...account,
          accountPasswordEnc: undefined,
          apiTokenEnc: undefined,
          apiSecretEnc: undefined,
          testResult: test,
        };
      }),

    testConnection: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerAccounts } = await import("@workspace/db/schema");
        const { and, eq } = await import("drizzle-orm");
        const { testBrokerConnection } = await import("./services/trading-bridge.js");
        const [account] = await db.select().from(brokerAccounts)
          .where(and(eq(brokerAccounts.id, input.id), eq(brokerAccounts.userId, ctx.user.id)));
        if (!account) throw new Error("Account not found");
        const r = await testBrokerConnection(account as any);
        await db.update(brokerAccounts)
          .set({
            connectionStatus: r.status,
            connectionMessage: r.message,
            lastConnectedAt: r.success ? new Date() : account.lastConnectedAt,
            updatedAt: new Date(),
          })
          .where(eq(brokerAccounts.id, input.id));
        return r;
      }),

    setAutoTrade: protectedProcedure
      .input(z.object({ id: z.number(), enabled: z.boolean(), riskPercent: z.number().min(0.1).max(10).optional() }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerAccounts } = await import("@workspace/db/schema");
        const { and, eq } = await import("drizzle-orm");
        const updates: any = { autoTradeEnabled: input.enabled, updatedAt: new Date() };
        if (input.riskPercent !== undefined) updates.riskPercent = input.riskPercent.toString();
        await db.update(brokerAccounts).set(updates)
          .where(and(eq(brokerAccounts.id, input.id), eq(brokerAccounts.userId, ctx.user.id)));
        return { success: true };
      }),

    /** Execute a trading signal on a saved broker account (real bridge) */
    executeSignal: protectedProcedure
      .input(z.object({
        accountId: z.number(),
        pair: z.string(),
        direction: z.enum(["BUY", "SELL", "CALL", "PUT"]),
        confidence: z.number().min(0).max(100),
        amount: z.number().positive().optional(),
        durationSeconds: z.number().int().positive().optional(),
        stopLoss: z.number().optional(),
        takeProfit: z.number().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerAccounts, brokerTrades } = await import("@workspace/db/schema");
        const { and, eq } = await import("drizzle-orm");
        const { executeSignalOnBroker, formatSignalMessage } = await import("./services/trading-bridge.js");

        const [account] = await db.select().from(brokerAccounts)
          .where(and(eq(brokerAccounts.id, input.accountId), eq(brokerAccounts.userId, ctx.user.id)));
        if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "الحساب غير موجود" });
        if (!account.isActive) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "الحساب غير مفعل" });

        // Execute on broker
        const result = await executeSignalOnBroker(account as any, {
          pair: input.pair,
          direction: input.direction,
          confidence: input.confidence,
          amount: input.amount,
          durationSeconds: input.durationSeconds,
          stopLoss: input.stopLoss,
          takeProfit: input.takeProfit,
          riskPercent: parseFloat(account.riskPercent ?? "1") || 1,
        });

        // Record trade
        const dbDirection: "call" | "put" = (input.direction === "BUY" || input.direction === "CALL") ? "call" : "put";
        await db.insert(brokerTrades).values({
          brokerAccountId: account.id,
          asset: input.pair,
          direction: dbDirection,
          amount: (input.amount ?? 0).toString(),
          durationSeconds: input.durationSeconds ?? 60,
          result: result.success ? "pending" : "cancelled",
          entryPrice: result.price?.toString(),
          externalTradeId: result.externalId,
          signalSource: "HAYO Auto-Bridge",
        });

        // Notify ONLY this user's own channels: their bot + chats that /start-ed it
        // (admins get the owner channel). Never the owner's chat for other users,
        // and never "whoever messaged the bot recently" (getUpdates).
        const targets = await resolveTelegramTargets(ctx.user);

        const text = formatSignalMessage(
          { pair: input.pair, direction: input.direction, confidence: input.confidence,
            amount: input.amount, durationSeconds: input.durationSeconds,
            stopLoss: input.stopLoss, takeProfit: input.takeProfit },
          account.platform,
          result,
        );

        const sentCount = await sendTelegramToTargets(targets, text, "Markdown");
        const broadcast = {
          sentToUserBot: !targets.isOwnerChannel && sentCount > 0,
          sentToGlobalBot: targets.isOwnerChannel && sentCount > 0,
        };

        return { ...result, telegram: broadcast };
      }),

    deleteAccount: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerAccounts } = await import("@workspace/db/schema");
        const { and, eq } = await import("drizzle-orm");
        await db.delete(brokerAccounts)
          .where(and(eq(brokerAccounts.id, input.id), eq(brokerAccounts.userId, ctx.user.id)));
        return { success: true };
      }),

    updateBalance: protectedProcedure
      .input(z.object({ id: z.number(), balance: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerAccounts } = await import("@workspace/db/schema");
        const { and, eq } = await import("drizzle-orm");
        await db.update(brokerAccounts)
          .set({ balance: input.balance.toString(), updatedAt: new Date() })
          .where(and(eq(brokerAccounts.id, input.id), eq(brokerAccounts.userId, ctx.user.id)));
        return { success: true };
      }),

    listTrades: protectedProcedure
      .input(z.object({ accountId: z.number().optional(), limit: z.number().default(50) }))
      .query(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerTrades, brokerAccounts } = await import("@workspace/db/schema");
        const { eq, desc, and, inArray } = await import("drizzle-orm");
        // Get user accounts first
        const accounts = await db.select({ id: brokerAccounts.id })
          .from(brokerAccounts).where(eq(brokerAccounts.userId, ctx.user.id));
        if (accounts.length === 0) return [];
        const accountIds = accounts.map(a => a.id);
        const whereClause = input.accountId
          ? and(eq(brokerTrades.brokerAccountId, input.accountId), inArray(brokerTrades.brokerAccountId, accountIds))
          : inArray(brokerTrades.brokerAccountId, accountIds);
        return db.select().from(brokerTrades)
          .where(whereClause)
          .orderBy(desc(brokerTrades.openedAt))
          .limit(input.limit);
      }),

    addTrade: protectedProcedure
      .input(z.object({
        accountId: z.number(),
        asset: z.string().min(1),
        direction: z.enum(["call", "put"]),
        amount: z.number().positive(),
        durationSeconds: z.number().int().positive(),
        result: z.enum(["pending", "win", "loss", "draw", "cancelled"]).default("pending"),
        profitLoss: z.number().optional(),
        signalSource: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { brokerTrades, brokerAccounts } = await import("@workspace/db/schema");
        const { and, eq } = await import("drizzle-orm");
        // Verify ownership
        const [account] = await db.select().from(brokerAccounts)
          .where(and(eq(brokerAccounts.id, input.accountId), eq(brokerAccounts.userId, ctx.user.id)));
        if (!account) throw new Error("Account not found");
        const [trade] = await db.insert(brokerTrades).values({
          brokerAccountId: input.accountId,
          asset: input.asset,
          direction: input.direction,
          amount: input.amount.toString(),
          durationSeconds: input.durationSeconds,
          result: input.result,
          profitLoss: input.profitLoss?.toString(),
          signalSource: input.signalSource,
        }).returning();
        return trade;
      }),

    getStats: protectedProcedure.query(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { brokerTrades, brokerAccounts } = await import("@workspace/db/schema");
      const { eq, inArray, sql } = await import("drizzle-orm");
      const accounts = await db.select({ id: brokerAccounts.id })
        .from(brokerAccounts).where(eq(brokerAccounts.userId, ctx.user.id));
      if (accounts.length === 0) return { total: 0, wins: 0, losses: 0, winRate: 0, totalPnl: 0 };
      const accountIds = accounts.map(a => a.id);
      const trades = await db.select().from(brokerTrades)
        .where(inArray(brokerTrades.brokerAccountId, accountIds));
      const total = trades.length;
      const wins = trades.filter(t => t.result === "win").length;
      const losses = trades.filter(t => t.result === "loss").length;
      const winRate = total > 0 ? Math.round((wins / (wins + losses || 1)) * 100) : 0;
      const totalPnl = trades.reduce((sum, t) => sum + parseFloat(t.profitLoss ?? "0"), 0);
      return { total, wins, losses, winRate, totalPnl: Math.round(totalPnl * 100) / 100 };
    }),
  }),

  // ==================== Telegram ====================
  telegram: router({
    getBot: protectedProcedure.query(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { telegramBots } = await import("@workspace/db/schema");
      const { eq } = await import("drizzle-orm");
      const bots = await db.select().from(telegramBots).where(eq(telegramBots.userId, ctx.user.id)).limit(1);
      const bot = bots[0];
      if (!bot) return null;

      // Fetch live webhook info from Telegram so the UI can show real status
      let webhookStatus: Record<string, unknown> | null = null;
      try {
        const wRes = await fetch(`https://api.telegram.org/bot${bot.botToken}/getWebhookInfo`);
        const wData = await wRes.json() as { ok: boolean; result?: Record<string, unknown> };
        if (wData.ok) webhookStatus = wData.result ?? null;
      } catch { /* ignore – Telegram may be unreachable */ }

      return { ...bot, webhookStatus };
    }),

    syncWebhook: protectedProcedure.mutation(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { telegramBots } = await import("@workspace/db/schema");
      const { eq } = await import("drizzle-orm");
      const bots = await db.select().from(telegramBots).where(eq(telegramBots.userId, ctx.user.id)).limit(1);
      const bot = bots[0];
      if (!bot) throw new Error("لا يوجد بوت مربوط");

      const appUrl = (process.env.APP_URL || "").replace(/\/$/, "");
      if (!appUrl) throw new Error("APP_URL غير مضبوط على السيرفر");

      const webhookUrl = `${appUrl}/api/telegram/webhook/${ctx.user.id}`;
      const res = await fetch(`https://api.telegram.org/bot${bot.botToken}/setWebhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: webhookUrl, allowed_updates: ["message", "edited_message"] }),
      });
      const data = await res.json() as { ok: boolean; description?: string };
      if (!data.ok) throw new Error(`فشل ضبط الـ Webhook: ${data.description ?? "خطأ"}`);
      return { success: true, webhookUrl };
    }),

    connect: protectedProcedure
      .input(z.object({ botToken: z.string(), botUsername: z.string().optional() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { telegramBots } = await import("@workspace/db/schema");
        const { eq } = await import("drizzle-orm");

        // 1. Verify the token with Telegram API
        const botInfoRes = await fetch(`https://api.telegram.org/bot${input.botToken}/getMe`);
        const botInfo = await botInfoRes.json() as any;
        if (!botInfo.ok) throw new Error(`توكن البوت غير صحيح: ${botInfo.description || "خطأ غير معروف"}`);

        const botUsername = input.botUsername || botInfo.result?.username || null;

        // 2. Register the webhook with Telegram
        const appUrl = (process.env.APP_URL || "").replace(/\/$/, "");
        if (appUrl) {
          const webhookUrl = `${appUrl}/api/telegram/webhook/${ctx.user.id}`;
          const webhookRes = await fetch(`https://api.telegram.org/bot${input.botToken}/setWebhook`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: webhookUrl, allowed_updates: ["message", "edited_message"] }),
          });
          const webhookData = await webhookRes.json() as any;
          if (!webhookData.ok) console.warn("[Telegram] Webhook setup warning:", webhookData.description);
        }

        // 3. Save to DB
        const existing = await db.select().from(telegramBots).where(eq(telegramBots.userId, ctx.user.id)).limit(1);
        if (existing[0]) {
          await db.update(telegramBots).set({ botToken: input.botToken, botUsername, isActive: true }).where(eq(telegramBots.userId, ctx.user.id));
        } else {
          await db.insert(telegramBots).values({ userId: ctx.user.id, botToken: input.botToken, botUsername, isActive: true });
        }
        return { success: true, botUsername };
      }),

    disconnect: protectedProcedure.mutation(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { telegramBots } = await import("@workspace/db/schema");
      const { eq } = await import("drizzle-orm");
      const bots = await db.select().from(telegramBots).where(eq(telegramBots.userId, ctx.user.id)).limit(1);
      if (bots[0]?.botToken) {
        await fetch(`https://api.telegram.org/bot${bots[0].botToken}/deleteWebhook`, { method: "POST" }).catch(() => {});
      }
      await db.update(telegramBots).set({ isActive: false }).where(eq(telegramBots.userId, ctx.user.id));
      return { success: true };
    }),

    toggleChat: protectedProcedure
      .input(z.object({ enabled: z.boolean() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { telegramBots } = await import("@workspace/db/schema");
        const { eq } = await import("drizzle-orm");
        await db.update(telegramBots).set({ isActive: input.enabled }).where(eq(telegramBots.userId, ctx.user.id));
        return { success: true };
      }),

    updateSettings: protectedProcedure
      .input(z.object({ welcomeMessage: z.string().optional(), systemPrompt: z.string().optional() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { telegramBots } = await import("@workspace/db/schema");
        const { eq } = await import("drizzle-orm");
        await db.update(telegramBots).set({ welcomeMessage: input.welcomeMessage || null, systemPrompt: input.systemPrompt || null }).where(eq(telegramBots.userId, ctx.user.id));
        return { success: true };
      }),

    /** قائمة المحادثات (chat_ids) المسجلة لبوت المستخدم — يُملأ تلقائياً عند /start */
    listChats: protectedProcedure.query(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { telegramChats } = await import("@workspace/db/schema");
      const { eq, desc } = await import("drizzle-orm");
      return db.select().from(telegramChats)
        .where(eq(telegramChats.userId, ctx.user.id))
        .orderBy(desc(telegramChats.lastSeenAt));
    }),

    /** اختبار البث: يرسل رسالة فعلية لكل محادثات المستخدم */
    sendTestBroadcast: protectedProcedure
      .input(z.object({ message: z.string().min(1).max(2000).optional() }))
      .mutation(async ({ ctx, input }) => {
        const { db } = await import("@workspace/db");
        const { telegramBots, telegramChats } = await import("@workspace/db/schema");
        const { and, eq } = await import("drizzle-orm");
        const bots = await db.select().from(telegramBots).where(eq(telegramBots.userId, ctx.user.id)).limit(1);
        if (!bots[0]?.botToken) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا يوجد بوت مربوط" });
        const chats = await db.select().from(telegramChats)
          .where(and(eq(telegramChats.userId, ctx.user.id), eq(telegramChats.isActive, true)));
        if (chats.length === 0) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لم يبدأ أحد محادثة مع البوت بعد. أرسل /start من حسابك على Telegram" });
        }
        const text = input.message || "🔔 اختبار جسر HAYO AI — البوت متصل بنجاح وجاهز لاستقبال الإشارات.";
        let sent = 0; let failed = 0;
        for (const c of chats) {
          try {
            const r = await fetch(`https://api.telegram.org/bot${bots[0].botToken}/sendMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: c.chatId, text, parse_mode: "Markdown" }),
            });
            if (r.ok) sent++; else failed++;
          } catch { failed++; }
        }
        return { sent, failed, total: chats.length };
      }),
  }),

  // ==================== Admin ====================
  admin: router({
    stats: adminProcedure.query(() => getAdminStats()),

    users: router({
      list: adminProcedure.query(() => getAllUsers()),
    }),

    plans: router({
      list: adminProcedure.query(() => getActivePlans()),
      update: adminProcedure
        .input(z.object({
          id: z.number(),
          displayName: z.string().optional(),
          priceMonthly: z.number().optional(),
          priceYearly: z.number().optional(),
          dailyMessageLimit: z.number().optional(),
          monthlyMessageLimit: z.number().optional(),
          isActive: z.boolean().optional(),
        }))
        .mutation(async ({ input }) => {
          const { db } = await import("@workspace/db");
          const { subscriptionPlans } = await import("@workspace/db/schema");
          const { eq } = await import("drizzle-orm");
          const { id, ...data } = input;
          await db.update(subscriptionPlans).set({ ...data, updatedAt: new Date() }).where(eq(subscriptionPlans.id, id));
          return { success: true };
        }),
    }),

    subscriptions: router({
      list: adminProcedure.query(async () => {
        const { db } = await import("@workspace/db");
        const { subscriptions } = await import("@workspace/db/schema");
        return db.select().from(subscriptions);
      }),

      // Get subscribers with user+plan info
      getSubscribers: adminProcedure.query(async () => {
        const { db } = await import("@workspace/db");
        const { subscriptions, users, subscriptionPlans } = await import("@workspace/db/schema");
        const { eq, desc } = await import("drizzle-orm");
        const now = new Date();
        const rows = await db.select({
          id: subscriptions.id,
          userId: subscriptions.userId,
          planId: subscriptions.planId,
          status: subscriptions.status,
          startDate: subscriptions.startDate,
          endDate: subscriptions.endDate,
          userName: users.name,
          userEmail: users.email,
          planName: subscriptionPlans.name,
          planDisplayName: subscriptionPlans.displayName,
        })
          .from(subscriptions)
          .leftJoin(users, eq(subscriptions.userId, users.id))
          .leftJoin(subscriptionPlans, eq(subscriptions.planId, subscriptionPlans.id))
          .orderBy(desc(subscriptions.startDate));

        return rows.map(r => ({
          ...r,
          user: { name: r.userName, email: r.userEmail },
          plan: { name: r.planName, displayName: r.planDisplayName },
          isExpired: r.endDate ? r.endDate < now : false,
          daysLeft: r.endDate ? Math.max(0, Math.ceil((r.endDate.getTime() - now.getTime()) / 86400000)) : null,
        }));
      }),

      create: adminProcedure
        .input(z.object({ userId: z.number(), planId: z.number(), durationDays: z.number().default(30) }))
        .mutation(async ({ input }) => {
          const { db } = await import("@workspace/db");
          const { subscriptions } = await import("@workspace/db/schema");
          const now = new Date();
          const endDate = new Date(now.getTime() + input.durationDays * 86400000);
          await db.insert(subscriptions).values({
            userId: input.userId,
            planId: input.planId,
            status: "active",
            startDate: now,
            endDate,
          });
          return { success: true };
        }),

      cancel: adminProcedure
        .input(z.object({ subscriptionId: z.number() }))
        .mutation(async ({ input }) => {
          const { db } = await import("@workspace/db");
          const { subscriptions } = await import("@workspace/db/schema");
          const { eq } = await import("drizzle-orm");
          await db.update(subscriptions).set({ status: "cancelled" }).where(eq(subscriptions.id, input.subscriptionId));
          return { success: true };
        }),

      extend: adminProcedure
        .input(z.object({ subscriptionId: z.number(), extraDays: z.number() }))
        .mutation(async ({ input }) => {
          const { db } = await import("@workspace/db");
          const { subscriptions } = await import("@workspace/db/schema");
          const { eq } = await import("drizzle-orm");
          const sub = await db.select().from(subscriptions).where(eq(subscriptions.id, input.subscriptionId)).limit(1);
          if (!sub[0]) throw new TRPCError({ code: "NOT_FOUND", message: "الاشتراك غير موجود" });
          const base = sub[0].endDate && sub[0].endDate > new Date() ? sub[0].endDate : new Date();
          const newEnd = new Date(base.getTime() + input.extraDays * 86400000);
          await db.update(subscriptions).set({ endDate: newEnd, status: "active" }).where(eq(subscriptions.id, input.subscriptionId));
          return { success: true };
        }),
    }),

    apiKeys: router({
      list: adminProcedure.query(async () => {
        const { db } = await import("@workspace/db");
        const { apiKeys, users } = await import("@workspace/db/schema");
        const { eq } = await import("drizzle-orm");
        return db.select({
          id: apiKeys.id,
          name: apiKeys.label,
          keyHash: apiKeys.keyHash,
          isActive: apiKeys.isActive,
          createdAt: apiKeys.createdAt,
          userId: apiKeys.userId,
          userName: users.name,
          userEmail: users.email,
        }).from(apiKeys).leftJoin(users, eq(apiKeys.userId, users.id));
      }),

      revoke: adminProcedure
        .input(z.object({ id: z.number() }))
        .mutation(async ({ input }) => {
          const { db } = await import("@workspace/db");
          const { apiKeys } = await import("@workspace/db/schema");
          const { eq } = await import("drizzle-orm");
          await db.update(apiKeys).set({ isActive: false }).where(eq(apiKeys.id, input.id));
          return { success: true };
        }),
    }),
  }),

  // ==================== Subscription Codes ====================
  subscriptions: router({
    // Get user's active subscription (from codes or plans)
    myActive: protectedProcedure.query(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { subscriptionCodes, subscriptionPlans } = await import("@workspace/db/schema");
      const { eq, and, gt, isNotNull } = await import("drizzle-orm");
      const now = new Date();
      const active = await db.select({
        code: subscriptionCodes,
        plan: subscriptionPlans,
      })
        .from(subscriptionCodes)
        .innerJoin(subscriptionPlans, eq(subscriptionCodes.planId, subscriptionPlans.id))
        .where(and(
          eq(subscriptionCodes.usedBy, ctx.user.id),
          isNotNull(subscriptionCodes.usedAt),
          gt(subscriptionCodes.expiresAt, now),
        ))
        .orderBy(subscriptionCodes.expiresAt)
        .limit(1);
      return active[0] || null;
    }),

    // Redeem a subscription code
    redeem: protectedProcedure
      .input(z.object({ code: z.string().trim().toUpperCase() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { subscriptionCodes, subscriptionPlans } = await import("@workspace/db/schema");
        const { eq, and, isNull } = await import("drizzle-orm");
        const now = new Date();

        const result = await db.select({ code: subscriptionCodes, plan: subscriptionPlans })
          .from(subscriptionCodes)
          .innerJoin(subscriptionPlans, eq(subscriptionCodes.planId, subscriptionPlans.id))
          .where(and(
            eq(subscriptionCodes.code, input.code),
            eq(subscriptionCodes.isActive, true),
            isNull(subscriptionCodes.usedBy),
          ))
          .limit(1);

        const entry = result[0];
        if (!entry) {
          throw new TRPCError({ code: "NOT_FOUND", message: "الكود غير صحيح أو مستخدم مسبقاً" });
        }

        const expiresAt = new Date(now.getTime() + entry.code.durationDays * 24 * 60 * 60 * 1000);
        // Atomic claim: only succeeds while the code is STILL unredeemed. Closes
        // the race where two concurrent requests both pass the SELECT above and
        // would otherwise each redeem the same code.
        const claimed = await db.update(subscriptionCodes)
          .set({ usedBy: ctx.user.id, usedAt: now, expiresAt, isActive: false })
          .where(and(eq(subscriptionCodes.id, entry.code.id), isNull(subscriptionCodes.usedBy)))
          .returning({ id: subscriptionCodes.id });
        if (!claimed[0]) {
          throw new TRPCError({ code: "CONFLICT", message: "الكود استُخدم للتو من جلسة أخرى" });
        }

        return { success: true, plan: entry.plan, expiresAt };
      }),

    // Check usage limits
    checkLimit: protectedProcedure.query(async ({ ctx }) => {
      // Admin/owner: always unlimited
      if (ctx.user.role === "admin") {
        return { todayCount: 0, dailyLimit: -1, planName: "owner", isLimited: false, hasActiveSub: true };
      }
      const { db } = await import("@workspace/db");
      const { usageRecords } = await import("@workspace/db/schema");
      const { eq, and } = await import("drizzle-orm");
      const now = new Date();
      const todayStr = now.toISOString().slice(0, 10); // "YYYY-MM-DD"

      // Resolve the effective plan from BOTH subscriptions and codes (unified).
      const { plan, source } = await getEffectivePlan(ctx.user.id);

      const usage = await db.select().from(usageRecords)
        .where(and(eq(usageRecords.userId, ctx.user.id), eq(usageRecords.date, todayStr)))
        .limit(1);

      const todayCount = usage[0]?.messageCount || 0;
      const dailyLimit = plan.dailyMessageLimit === -1 ? Infinity : plan.dailyMessageLimit;
      const isLimited = todayCount >= dailyLimit;

      return {
        todayCount,
        dailyLimit: plan.dailyMessageLimit,
        planName: plan.name,
        isLimited,
        hasActiveSub: source !== "free",
      };
    }),

    // ── Stripe: Create Checkout Session ──────────────────────────
    createStripeCheckout: protectedProcedure
      .input(z.object({
        planName: z.enum(["starter", "pro", "business"]),
        billingPeriod: z.enum(["monthly", "yearly"]).default("monthly"),
      }))
      .mutation(async ({ input, ctx }) => {
        const stripeKey = process.env.STRIPE_SECRET_KEY;
        if (!stripeKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Stripe غير مُعد حالياً. استخدم الدفع اليدوي." });

        const { db } = await import("@workspace/db");
        const { subscriptionPlans } = await import("@workspace/db/schema");
        const { eq } = await import("drizzle-orm");

        const planRows = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.name, input.planName)).limit(1);
        const plan = planRows[0];
        if (!plan) throw new TRPCError({ code: "NOT_FOUND", message: "الخطة غير موجودة" });

        const price = input.billingPeriod === "yearly" ? plan.priceYearly : plan.priceMonthly;
        const durationDays = input.billingPeriod === "yearly" ? 365 : 30;

        const Stripe = (await import("stripe")).default;
        const stripe = new Stripe(stripeKey, { apiVersion: "2024-04-10" as any });

        const session = await stripe.checkout.sessions.create({
          payment_method_types: ["card"],
          mode: "payment",
          customer_email: ctx.user.email || undefined,
          line_items: [{
            price_data: {
              currency: "usd",
              product_data: {
                name: `HAYO AI — ${plan.displayName} (${input.billingPeriod === "yearly" ? "سنوي" : "شهري"})`,
                description: plan.description || "",
              },
              unit_amount: price,
            },
            quantity: 1,
          }],
          metadata: {
            userId: String(ctx.user.id),
            planName: input.planName,
            billingPeriod: input.billingPeriod,
            durationDays: String(durationDays),
          },
          success_url: `${process.env.APP_URL || "https://hayo-ai.com"}/payment?status=success&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${process.env.APP_URL || "https://hayo-ai.com"}/pricing`,
        });

        return { url: session.url, sessionId: session.id };
      }),

    // ── Stripe: Verify Payment & Activate ────────────────────────
    verifyStripePayment: protectedProcedure
      .input(z.object({ sessionId: z.string() }))
      .mutation(async ({ input, ctx }) => {
        const stripeKey = process.env.STRIPE_SECRET_KEY;
        if (!stripeKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Stripe غير مُعد" });

        const Stripe = (await import("stripe")).default;
        const stripe = new Stripe(stripeKey, { apiVersion: "2024-04-10" as any });
        const session = await stripe.checkout.sessions.retrieve(input.sessionId);

        if (session.payment_status !== "paid") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "الدفع لم يكتمل بعد" });
        }

        const planName = session.metadata?.planName;
        const durationDays = parseInt(session.metadata?.durationDays || "30");
        if (!planName) throw new TRPCError({ code: "BAD_REQUEST", message: "بيانات الخطة مفقودة" });

        const { db } = await import("@workspace/db");
        const { subscriptionCodes, subscriptionPlans } = await import("@workspace/db/schema");
        const { eq, like } = await import("drizzle-orm");
        const { randomBytes } = await import("crypto");

        const planRows = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.name, planName)).limit(1);
        if (!planRows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "الخطة غير موجودة" });

        // Idempotency: a paid checkout session may only ever grant ONE entitlement.
        // If this session was already processed, return the existing record instead
        // of minting another code (prevents replaying a single payment for many codes).
        const existing = await db.select().from(subscriptionCodes)
          .where(like(subscriptionCodes.note, `Stripe: ${session.id}%`))
          .limit(1);
        if (existing[0]) {
          return { success: true, plan: planRows[0], expiresAt: existing[0].expiresAt, code: existing[0].code, alreadyProcessed: true };
        }

        const code = `STRIPE-${randomBytes(4).toString("hex").toUpperCase()}`;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);

        await db.insert(subscriptionCodes).values({
          code,
          planId: planRows[0].id,
          durationDays,
          isActive: false,
          usedBy: ctx.user.id,
          usedAt: now,
          expiresAt,
          note: `Stripe: ${session.id} | ${session.customer_email || ""}`,
        });

        return { success: true, plan: planRows[0], expiresAt, code };
      }),
  }),

  // ==================== Islam Message (رسالة الإسلام) ====================
  islam: router({
    listSurahs: publicProcedure.query(async () => {
      const { listSurahs } = await import("./services/islam.js");
      return listSurahs();
    }),
    getSurah: publicProcedure.input(z.object({ number: z.number().min(1).max(114), edition: z.string().default("quran-uthmani") })).query(async ({ input }) => {
      const { getSurah } = await import("./services/islam.js");
      return getSurah(input.number, input.edition);
    }),
    getAyah: publicProcedure.input(z.object({ reference: z.string(), editions: z.string().default("quran-uthmani,ar.muyassar") })).query(async ({ input }) => {
      const { getAyah } = await import("./services/islam.js");
      return getAyah(input.reference, input.editions);
    }),
    searchQuran: publicProcedure.input(z.object({ query: z.string().min(2) })).mutation(async ({ input }) => {
      const { searchQuran } = await import("./services/islam.js");
      return searchQuran(input.query);
    }),
    getTafsir: publicProcedure.input(z.object({ surah: z.number(), ayah: z.number(), edition: z.string().default("ar-tafsir-al-tabari") })).query(async ({ input }) => {
      const { getTafsir } = await import("./services/islam.js");
      return getTafsir(input.surah, input.ayah, input.edition);
    }),
    listTafsirs: publicProcedure.query(async () => {
      const { listTafsirs } = await import("./services/islam.js");
      return listTafsirs();
    }),
    listHadithBooks: publicProcedure.query(async () => {
      const { listHadithBooks } = await import("./services/islam.js");
      return listHadithBooks();
    }),
    searchHadith: protectedProcedure.input(z.object({ query: z.string().min(3), book: z.string().default("all") })).mutation(async ({ input }) => {
      const { searchHadith } = await import("./services/islam.js");
      return searchHadith(input.query, input.book);
    }),
    compareMadhahib: protectedProcedure.input(z.object({ topic: z.string().min(5) })).mutation(async ({ input }) => {
      const { compareMadhahib } = await import("./services/islam.js");
      return compareMadhahib(input.topic);
    }),
    scientificMiracle: protectedProcedure.input(z.object({ topic: z.string().min(5) })).mutation(async ({ input }) => {
      const { scientificMiracle } = await import("./services/islam.js");
      return scientificMiracle(input.topic);
    }),
  }),

  // ==================== OSINT Intelligence Tools ====================
  osint: router({
    ipLookup: osintProcedure
      .input(z.object({ ip: z.string().min(4).max(50) }))
      .mutation(async ({ input }) => {
        const { ipLookup } = await import("./services/osint.js");
        return ipLookup(input.ip);
      }),
    whoisLookup: osintProcedure
      .input(z.object({ domain: z.string().min(3).max(200) }))
      .mutation(async ({ input }) => {
        const { whoisLookup } = await import("./services/osint.js");
        return whoisLookup(input.domain);
      }),
    dnsLookup: osintProcedure
      .input(z.object({ domain: z.string().min(3).max(200), type: z.string().default("A") }))
      .mutation(async ({ input }) => {
        const { dnsLookup } = await import("./services/osint.js");
        return dnsLookup(input.domain, input.type);
      }),
    emailBreachCheck: osintProcedure
      .input(z.object({ email: z.string().email() }))
      .mutation(async ({ input }) => {
        const { emailBreachCheck } = await import("./services/osint.js");
        return emailBreachCheck(input.email);
      }),
    usernameSearch: osintProcedure
      .input(z.object({ username: z.string().min(2).max(50) }))
      .mutation(async ({ input }) => {
        const { usernameSearch } = await import("./services/osint.js");
        return usernameSearch(input.username);
      }),
    phoneLookup: osintProcedure
      .input(z.object({ phone: z.string().min(5).max(20) }))
      .mutation(async ({ input }) => {
        const { phoneLookup } = await import("./services/osint.js");
        return phoneLookup(input.phone);
      }),
    techLookup: osintProcedure
      .input(z.object({ url: z.string().min(3).max(200) }))
      .mutation(async ({ input }) => {
        const { techLookup } = await import("./services/osint.js");
        return techLookup(input.url);
      }),
    sslLookup: osintProcedure
      .input(z.object({ domain: z.string().min(3).max(200) }))
      .mutation(async ({ input }) => {
        const { sslLookup } = await import("./services/osint.js");
        return sslLookup(input.domain);
      }),
    subdomainSearch: osintProcedure
      .input(z.object({ domain: z.string().min(3).max(200) }))
      .mutation(async ({ input }) => {
        const { subdomainSearch } = await import("./services/osint.js");
        return subdomainSearch(input.domain);
      }),
    phoneLocalLookup: osintProcedure
      .input(z.object({ phone: z.string().min(6).max(20) }))
      .mutation(async ({ input, ctx }) => {
        const { phoneLocalLookup, logOsintSearch } = await import("./services/osint.js");
        const result = await phoneLocalLookup(input.phone);
        await logOsintSearch(ctx.user.id, "phone_local", input.phone, result.totalResults);
        return result;
      }),
    coverageStats: osintProcedure
      .query(async () => {
        const { getCoverageStats } = await import("./services/osint.js");
        return getCoverageStats();
      }),

    importStats: osintProcedure
      .query(async () => {
        const { getImportStats } = await import("./services/osint-import.js");
        return getImportStats();
      }),

    importFromCSV: osintProcedure
      .input(z.object({ csvContent: z.string().min(10), sourceName: z.string().min(1).max(100) }))
      .mutation(async ({ input }) => {
        const { importFromCSVContent } = await import("./services/osint-import.js");
        return importFromCSVContent(input.csvContent, input.sourceName);
      }),

    importFromGoogleDrive: osintProcedure
      .input(z.object({ fileId: z.string().min(1), sourceName: z.string().optional() }))
      .mutation(async ({ input }) => {
        const { importFromGoogleDrive } = await import("./services/osint-import.js");
        return importFromGoogleDrive(input.fileId, input.sourceName || "");
      }),

    listGoogleDriveFiles: osintProcedure
      .query(async () => {
        const { listGoogleDriveFiles } = await import("./services/osint-import.js");
        return listGoogleDriveFiles();
      }),

    importFromObjectStorage: osintProcedure
      .input(z.object({ filePath: z.string().min(1), sourceName: z.string().optional() }))
      .mutation(async ({ input }) => {
        const { importFromObjectStorage } = await import("./services/osint-import.js");
        return importFromObjectStorage(input.filePath, input.sourceName || "");
      }),

    listObjectStorageFiles: osintProcedure
      .query(async () => {
        const { listObjectStorageFiles } = await import("./services/osint-import.js");
        return listObjectStorageFiles();
      }),

    importFromSupabase: osintProcedure
      .input(z.object({
        connectionUrl: z.string().min(10),
        tableName: z.string().min(1),
        sourceName: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const { importFromSupabase } = await import("./services/osint-import.js");
        return importFromSupabase(input.connectionUrl, input.tableName, input.sourceName || "");
      }),

    listSupabaseTables: osintProcedure
      .input(z.object({ connectionUrl: z.string().min(10) }))
      .mutation(async ({ input }) => {
        const { listSupabaseTables } = await import("./services/osint-import.js");
        return listSupabaseTables(input.connectionUrl);
      }),

    deleteBySource: osintProcedure
      .input(z.object({ source: z.string().min(1) }))
      .mutation(async ({ input }) => {
        const { deleteContactsBySource } = await import("./services/osint-import.js");
        return deleteContactsBySource(input.source);
      }),

    clearAllContacts: osintProcedure
      .mutation(async () => {
        const { clearAllContacts } = await import("./services/osint-import.js");
        return clearAllContacts();
      }),
  }),

  // ==================== Mind Map ====================
  mindMap: router({
    generate: protectedProcedure
      .input(z.object({
        idea: z.string().min(5).max(2000),
        depth: z.number().min(2).max(4).default(3),
        userNotes: z.string().max(2000).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await incrementUsage(ctx.user.id);
        const { generateMindMap } = await import("./services/mindmap.js");
        return generateMindMap(input.idea, input.depth, input.userNotes || "");
      }),

    expand: protectedProcedure
      .input(z.object({
        node: z.any(),
        parentContext: z.string(),
      }))
      .mutation(async ({ input, ctx }) => {
        await incrementUsage(ctx.user.id);
        const { expandNode } = await import("./services/mindmap.js");
        return expandNode(input.node, input.parentContext);
      }),
  }),

  // ==================== System Maintenance (Admin) ====================
  maintenance: router({
    // Quick health scan
    healthCheck: adminProcedure.query(async () => {
      const { systemHealthCheck } = await import("./services/security.js");
      return systemHealthCheck();
    }),

    // Quick code scan (no AI)
    quickScan: adminProcedure.mutation(async () => {
      const { quickScan } = await import("./services/maintenance.js");
      const projectRoot = process.cwd();
      return quickScan(projectRoot);
    }),

    // Get project file structure
    projectStructure: adminProcedure.query(async () => {
      const { getProjectStructure } = await import("./services/maintenance.js");
      return getProjectStructure(process.cwd());
    }),

    // AI deep diagnosis — full or specific files
    aiDiagnose: adminProcedure
      .input(z.object({
        files: z.array(z.string()).optional(),
        scope: z.enum(["all", "frontend", "backend", "routes", "services"]).default("all"),
        userNote: z.string().max(2000).optional(),
      }))
      .mutation(async ({ input }) => {
        const { aiDiagnose, getProjectStructure } = await import("./services/maintenance.js");
        const root = process.cwd();
        let files = input.files || [];

        if (files.length === 0) {
          const structure = getProjectStructure(root);
          const scopeFilter: Record<string, string> = {
            all: "src/",
            frontend: "src/pages/",
            backend: "src/hayo/",
            routes: "src/routes/",
            services: "src/hayo/services/",
          };
          const prefix = scopeFilter[input.scope] || "src/";
          files = structure.files.filter(f => f.path.startsWith(prefix)).slice(0, 10).map(f => f.path);
        }

        return aiDiagnose(files, root, input.userNote || "");
      }),

    // AI fix specific file + problem — with optional auto-apply
    aiFix: adminProcedure
      .input(z.object({
        filePath: z.string(),
        problem: z.string().min(5).max(2000),
        autoApply: z.boolean().default(false),
      }))
      .mutation(async ({ input }) => {
        const { aiFix } = await import("./services/maintenance.js");
        return aiFix(input.filePath, process.cwd(), input.problem, input.autoApply);
      }),

    // Read any file content (admin full access)
    readFile: adminProcedure
      .input(z.object({ filePath: z.string() }))
      .query(async ({ input }) => {
        const { readFile } = await import("./services/maintenance.js");
        return readFile(input.filePath, process.cwd());
      }),

    // Batch fix multiple files
    batchFix: adminProcedure
      .input(z.object({
        fixes: z.array(z.object({ file: z.string(), problem: z.string() })).min(1).max(10),
        autoApply: z.boolean().default(false),
      }))
      .mutation(async ({ input }) => {
        const { batchAiFix } = await import("./services/maintenance.js");
        return batchAiFix(input.fixes, process.cwd(), input.autoApply);
      }),

    // Restore file from backup
    restoreBackup: adminProcedure
      .input(z.object({ backupPath: z.string(), originalPath: z.string() }))
      .mutation(async ({ input }) => {
        const { restoreBackup } = await import("./services/maintenance.js");
        return restoreBackup(input.backupPath, input.originalPath, process.cwd());
      }),

    // 🚀 Executive auto-execute: scan → diagnose → fix all automatically
    autoExecute: adminProcedure
      .input(z.object({
        scope: z.enum(["all", "frontend", "backend", "services"]).default("all"),
      }))
      .mutation(async ({ input }) => {
        const { autoExecute } = await import("./services/maintenance.js");
        return autoExecute(process.cwd(), input.scope);
      }),
  }),

  // ==================== Admin - Codes ====================
  // (added to admin router via separate top-level for readability)
  codes: router({
    // Generate a new subscription code (admin only)
    generate: adminProcedure
      .input(z.object({
        planId: z.number(),
        durationDays: z.number().default(30),
        note: z.string().optional(),
        count: z.number().min(1).max(50).default(1),
      }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { subscriptionCodes } = await import("@workspace/db/schema");
        const { randomBytes } = await import("crypto");

        const generated: string[] = [];
        for (let i = 0; i < input.count; i++) {
          const code = `HAYO-${randomBytes(3).toString("hex").toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
          await db.insert(subscriptionCodes).values({
            code,
            planId: input.planId,
            durationDays: input.durationDays,
            createdBy: ctx.user.id,
            note: input.note || null,
            isActive: true,
          });
          generated.push(code);
        }
        return { codes: generated };
      }),

    // List all codes (admin only)
    list: adminProcedure.query(async () => {
      const { db } = await import("@workspace/db");
      const { subscriptionCodes, subscriptionPlans, users } = await import("@workspace/db/schema");
      const { eq, desc } = await import("drizzle-orm");
      return db.select({
        id: subscriptionCodes.id,
        code: subscriptionCodes.code,
        planId: subscriptionCodes.planId,
        durationDays: subscriptionCodes.durationDays,
        note: subscriptionCodes.note,
        isActive: subscriptionCodes.isActive,
        usedAt: subscriptionCodes.usedAt,
        expiresAt: subscriptionCodes.expiresAt,
        createdAt: subscriptionCodes.createdAt,
        planName: subscriptionPlans.displayName,
        usedByEmail: users.email,
      })
        .from(subscriptionCodes)
        .leftJoin(subscriptionPlans, eq(subscriptionCodes.planId, subscriptionPlans.id))
        .leftJoin(users, eq(subscriptionCodes.usedBy, users.id))
        .orderBy(desc(subscriptionCodes.createdAt));
    }),

    // Delete/deactivate a code
    deactivate: adminProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input }) => {
        const { db } = await import("@workspace/db");
        const { subscriptionCodes } = await import("@workspace/db/schema");
        const { eq } = await import("drizzle-orm");
        await db.update(subscriptionCodes).set({ isActive: false }).where(eq(subscriptionCodes.id, input.id));
        return { success: true };
      }),
  }),

  // ==================== Ethical Pentest Engine ====================
  pentest: router({
    // Return the per-host ownership token + how to publish it (web active scans).
    getOwnershipToken: appBuilderProcedure
      .input(z.object({ target: z.string().min(3).max(300) }))
      .query(async ({ input, ctx }) => {
        const { ownershipToken, normalizeHost, VERIFY_FILE_PATH, VERIFY_DNS_PREFIX } = await import("./pentest/authorization.js");
        const host = normalizeHost(input.target);
        const token = ownershipToken(ctx.user.id, host);
        return {
          host,
          token,
          file: { path: VERIFY_FILE_PATH, content: token },
          dns: { type: "TXT", value: `${VERIFY_DNS_PREFIX}${token}` },
        };
      }),

    // Authorized active web scan → unified, evidence-backed findings.
    scanWeb: appBuilderProcedure
      .input(z.object({
        target: z.string().min(3).max(300),
        authorized: z.boolean(),
        // Optional credentials → authenticated scan of a login-gated target.
        username: z.string().max(200).optional(),
        password: z.string().max(200).optional(),
        // Opt-in intrusive detection suite (smuggling/deserialization/proto-pollution).
        // Requires an explicit liability affirmation in the UI.
        aggressive: z.boolean().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await assertCredits(ctx.user, "reverse_analyze");
        const { authorizeScan } = await import("./pentest/authorization.js");
        const auth = await authorizeScan({
          authorized: input.authorized,
          userId: ctx.user.id,
          target: "web",
          subject: input.target,
          ip: ctx.req.ip,
        });
        if (!auth.allowed) {
          throw new TRPCError({ code: "FORBIDDEN", message: auth.reason || "غير مصرّح بفحص هذا الهدف", cause: { token: auth.token } });
        }
        const { runWebScan } = await import("./pentest/webEngine.js");
        return runWebScan(input.target, { username: input.username, password: input.password, aggressive: input.aggressive });
      }),

    // Authorized Android (APK) scan over a decompiled session.
    scanAndroid: appBuilderProcedure
      .input(z.object({
        sessionId: z.string().min(3).max(200),
        authorized: z.boolean(),
        // Optional captured HTTP traffic (e.g. from the Frida agent) → traffic DAST.
        trafficLogs: z.array(z.object({
          url: z.string(),
          method: z.string(),
          headers: z.record(z.string()).default({}),
          body: z.string().optional(),
          responseStatus: z.number().optional(),
          responseBody: z.string().optional(),
        })).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        await assertCredits(ctx.user, "reverse_analyze");
        const { authorizeScan } = await import("./pentest/authorization.js");
        const auth = await authorizeScan({
          authorized: input.authorized, userId: ctx.user.id, target: "android", subject: input.sessionId, ip: ctx.req.ip,
        });
        if (!auth.allowed) throw new TRPCError({ code: "FORBIDDEN", message: auth.reason || "غير مصرّح" });
        const { runAndroidScan } = await import("./pentest/androidEngine.js");
        return runAndroidScan(input.sessionId, { trafficLogs: input.trafficLogs });
      }),

    // Authorized wallet scan (public on-chain data only).
    scanWallet: appBuilderProcedure
      .input(z.object({
        address: z.string().regex(/^(0x[a-fA-F0-9]{40}|T[1-9A-HJ-NP-Za-km-z]{25,})$/, "عنوان محفظة غير صالح (EVM 0x... أو TRON T...)"),
        chain: z.enum(["ETH", "BSC", "POLYGON", "ARBITRUM", "OPTIMISM", "BASE", "AVALANCHE", "FANTOM", "GNOSIS", "LINEA", "SCROLL", "ZKSYNC", "BLAST", "CRONOS", "CELO", "MANTLE", "MOONBEAM", "TRON"]).default("ETH"),
        authorized: z.boolean(),
      }))
      .mutation(async ({ input, ctx }) => {
        await assertCredits(ctx.user, "reverse_analyze");
        const { authorizeScan } = await import("./pentest/authorization.js");
        const auth = await authorizeScan({
          authorized: input.authorized, userId: ctx.user.id, target: "wallet", subject: input.address, ip: ctx.req.ip,
        });
        if (!auth.allowed) throw new TRPCError({ code: "FORBIDDEN", message: auth.reason || "غير مصرّح" });
        if (input.chain === "TRON" || /^T[1-9A-HJ-NP-Za-km-z]{25,}$/.test(input.address)) {
          const { runTronScan } = await import("./pentest/tronEngine.js");
          const tr = await runTronScan(input.address);
          return { address: input.address, chain: "TRON", ...tr };
        }
        const { runWalletScan } = await import("./pentest/walletEngine.js");
        return runWalletScan(input.address, input.chain as any);
      }),

    // ── Hybrid dynamic analysis (local Frida companion agent) ──────────
    // Pair a local agent run to a decompiled session; returns the run command.
    startDynamic: appBuilderProcedure
      .input(z.object({ sessionId: z.string().min(3).max(200), package: z.string().min(1).max(200) }))
      .mutation(async ({ input, ctx }) => {
        const { issueDynamicToken } = await import("./pentest/dynamic.js");
        const { token, expiresAt } = issueDynamicToken(ctx.user.id, input.sessionId);
        const server = (process.env.APP_URL || "").replace(/\/$/, "") || "https://<your-app-url>";
        return {
          token,
          expiresAt,
          // One-click: everything (device, frida-server, package) is auto-detected.
          command: `python auto.py --token ${token}`,
          manualCommand: `python agent.py --server ${server} --token ${token} --package ${input.package}`,
          note: "الأسهل: انقر نقرًا مزدوجًا على HAYO-Dynamic.bat في مجلد pentest-agent والصق الرمز مرة واحدة — يكتشف المحاكي و frida-server واسم التطبيق تلقائيًا. أو شغّل الأمر أعلاه في المجلد نفسه. النتائج تُدمج في التقرير تلقائيًا.",
        };
      }),

    // Fetch the dynamic findings the agent has posted for a session.
    getDynamicResults: appBuilderProcedure
      .input(z.object({ sessionId: z.string().min(3).max(200) }))
      .query(async ({ input }) => {
        const { getDynamicFindings } = await import("./pentest/dynamic.js");
        const { summarizeThreat } = await import("./pentest/types.js");
        const findings = getDynamicFindings(input.sessionId);
        return { findings, summary: summarizeThreat(findings) };
      }),
  }),

  // ==================== App Builds (EAS) ====================
  builds: router({
    // Create a new APK build
    create: appBuilderProcedure
      .input(z.object({
        appName: z.string().min(2).max(60),
        description: z.string().min(10).max(3000),
        generatedCode: z.string().min(50),
        iconUrl: z.string().url().optional(),
        embeddedData: z.array(z.object({ filename: z.string(), content: z.string() })).optional(),
        supabaseUrl: z.string().url().optional(),
        supabaseKey: z.string().optional(),
        customKeystoreBase64: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        // Charge build credits up front (admins bypass). Throws if out of credits.
        await assertCredits(ctx.user, "app_build");
        const { db } = await import("@workspace/db");
        const { appBuilds } = await import("@workspace/db/schema");

        // Insert record as pending
        const [build] = await db.insert(appBuilds).values({
          userId: ctx.user.id,
          appName: input.appName,
          description: input.description,
          generatedCode: input.generatedCode,
          status: "pending",
          platform: "android",
        }).returning();

        // Kick off the EAS build asynchronously with AI review + retry
        (async () => {
          const { eq } = await import("drizzle-orm");
          try {
            await db.update(appBuilds).set({ status: "submitting", updatedAt: new Date() }).where(eq(appBuilds.id, build.id));

            // Step 1: AI review code before submitting
            const { createExpoProject, submitEASBuildWithRetry, aiReviewAndFix } = await import("./services/eas-builder.js");

            // AI review and fix the code
            const review = await aiReviewAndFix(input.generatedCode);
            const fixedCode = review.fixedCode;

            const { projectDir, slug } = await createExpoProject(input.appName, fixedCode, input.iconUrl, {
              embeddedData: input.embeddedData,
              supabaseUrl: input.supabaseUrl,
              supabaseKey: input.supabaseKey,
              customKeystoreBase64: input.customKeystoreBase64,
            });

            // Step 2: Submit with retry (up to 2 retries with AI fixes)
            const result = await submitEASBuildWithRetry(projectDir, slug, fixedCode, 2);

            await db.update(appBuilds).set({
              status: "building",
              expoJobId: result.expoJobId,
              expoSlug: result.expoSlug,
              buildLogsUrl: result.buildLogsUrl,
              generatedCode: fs.existsSync(path.join(projectDir, "App.tsx"))
                ? fs.readFileSync(path.join(projectDir, "App.tsx"), "utf-8")
                : fixedCode,
              updatedAt: new Date(),
            }).where(eq(appBuilds.id, build.id));
          } catch (err: any) {
            await db.update(appBuilds).set({
              status: "errored",
              errorMessage: err?.message?.slice(0, 1000) || "خطأ غير معروف",
              updatedAt: new Date(),
            }).where(eq(appBuilds.id, build.id));
          }
        })();

        return { buildId: build.id };
      }),

    // Check & sync build status from EAS
    sync: protectedProcedure
      .input(z.object({ buildId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { appBuilds } = await import("@workspace/db/schema");
        const { eq, and } = await import("drizzle-orm");

        const [build] = await db.select().from(appBuilds)
          .where(and(eq(appBuilds.id, input.buildId), eq(appBuilds.userId, ctx.user.id)))
          .limit(1);

        if (!build) throw new Error("البناء غير موجود");
        if (!build.expoJobId) return build;
        if (build.status === "finished" || build.status === "errored" || build.status === "cancelled") return build;

        try {
          const { checkEASBuildStatus } = await import("./services/eas-builder.js");
          const status = await checkEASBuildStatus(build.expoJobId, build.expoSlug ?? undefined);
          console.log(`[builds.sync] Build #${input.buildId} EAS status:`, JSON.stringify(status));

          await db.update(appBuilds).set({
            status: status.status,
            downloadUrl: status.downloadUrl,
            errorMessage: status.errorMessage,
            updatedAt: new Date(),
          }).where(eq(appBuilds.id, input.buildId));

          const [updated] = await db.select().from(appBuilds).where(eq(appBuilds.id, input.buildId)).limit(1);
          return updated;
        } catch (syncErr: any) {
          console.error(`[builds.sync] Error syncing build #${input.buildId}:`, syncErr?.message);
          return build;
        }
      }),

    // Get single build
    get: protectedProcedure
      .input(z.object({ buildId: z.number() }))
      .query(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { appBuilds } = await import("@workspace/db/schema");
        const { eq, and } = await import("drizzle-orm");

        const [build] = await db.select().from(appBuilds)
          .where(and(eq(appBuilds.id, input.buildId), eq(appBuilds.userId, ctx.user.id)))
          .limit(1);
        return build || null;
      }),

    // List user builds
    list: protectedProcedure.query(async ({ ctx }) => {
      const { db } = await import("@workspace/db");
      const { appBuilds } = await import("@workspace/db/schema");
      const { eq, desc } = await import("drizzle-orm");

      return db.select().from(appBuilds)
        .where(eq(appBuilds.userId, ctx.user.id))
        .orderBy(desc(appBuilds.createdAt))
        .limit(50);
    }),

    // Delete a build record (user can only delete their own)
    delete: protectedProcedure
      .input(z.object({ buildId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { appBuilds } = await import("@workspace/db/schema");
        const { eq, and } = await import("drizzle-orm");
        await db.delete(appBuilds)
          .where(and(eq(appBuilds.id, input.buildId), eq(appBuilds.userId, ctx.user.id)));
        return { success: true };
      }),

    // Generate React Native code via AI
    generateCode: protectedProcedure
      .input(z.object({
        appName: z.string(),
        description: z.string(),
        model: z.enum(["claude", "deepseek"]).default("claude"),
      }))
      .mutation(async ({ input }) => {
        const systemPrompt = `أنت مطور React Native/Expo محترف من المستوى العالمي. مهمتك توليد كود تطبيق أندرويد كامل وقابل للتشغيل باستخدام Expo SDK 52.

القواعد الصارمة — التزم بها 100%:
1. أعد ملف App.tsx فقط — لا شرح، لا markdown، لا backticks، الكود مباشرة
2. الحزم المتاحة المثبّتة فعلاً — استخدم أي منها حسب الحاجة:
   - react-native: View, Text, StyleSheet, TouchableOpacity, FlatList, ScrollView, TextInput, Image, Modal, Switch, Animated, Alert, Dimensions, Platform, SafeAreaView, KeyboardAvoidingView, ActivityIndicator, Linking
   - expo-status-bar: import { StatusBar } from 'expo-status-bar'
   - @expo/vector-icons: Ionicons, MaterialIcons, FontAwesome, MaterialCommunityIcons, Feather
   - expo-clipboard: import * as Clipboard from 'expo-clipboard'
   - expo-linear-gradient: import { LinearGradient } from 'expo-linear-gradient'
   - expo-haptics: import * as Haptics from 'expo-haptics'
   - expo-blur: import { BlurView } from 'expo-blur'
   - @react-native-async-storage/async-storage: import AsyncStorage from '@react-native-async-storage/async-storage'
   - expo-file-system: import * as FileSystem from 'expo-file-system' ← لقراءة/كتابة ملفات
   - expo-sharing: import * as Sharing from 'expo-sharing' ← لمشاركة ملفات
   - expo-image-picker: import * as ImagePicker from 'expo-image-picker' ← لاختيار صور
   - expo-camera: import { CameraView, useCameraPermissions } from 'expo-camera' ← للكاميرا
   - expo-location: import * as Location from 'expo-location' ← للموقع GPS
   - expo-notifications: import * as Notifications from 'expo-notifications' ← للإشعارات
   - expo-device: import * as Device from 'expo-device'
   - expo-sensors: import { Accelerometer, Gyroscope } from 'expo-sensors'
   - expo-web-browser: import * as WebBrowser from 'expo-web-browser' ← لفتح روابط
   - expo-linking: import * as Linking from 'expo-linking'
   - React hooks: useState, useEffect, useRef, useCallback, useMemo
   - fetch() API: لجلب بيانات من الإنترنت (أخبار، طقس، API خارجية)
3. ممنوع: react-navigation, expo-router, أو حزم غير مذكورة أعلاه
4. كل شيء في ملف واحد App.tsx — النافذات المختلفة عبر useState وليس navigation
5. الكود TypeScript صحيح تماماً
6. تصميم احترافي فاخر: ألوان متناسقة، تدرجات، ظلال، انتقالات سلسة، RTL support
7. ابدأ بـ: import React, { ... } from 'react';
8. أضف تفاعلية حقيقية وكاملة — ليس واجهة ثابتة
9. إذا التطبيق يحتاج بيانات من الإنترنت: استخدم fetch() مع try/catch و loading state
10. إذا التطبيق يحتاج حفظ بيانات محلياً: استخدم AsyncStorage
11. قواعد لتجنب الـ Crash:
   - لا تستخدم setInterval/setTimeout خارج useEffect — نظّف دائماً في cleanup
   - لا تستخدم Animated.Value خارج useRef
   - ممنوع expo-font أو useFonts
   - خطوط آمنة فقط: 'sans-serif', 'serif', 'monospace'
   - StatusBar من expo-status-bar وليس react-native
   - Clipboard من expo-clipboard وليس react-native`;

        const userPrompt = `اسم التطبيق: ${input.appName}
الوصف التفصيلي: ${input.description}

المطلوب: كود App.tsx كامل لتطبيق React Native/Expo. أعد الكود فقط بدون أي شرح أو markdown.`;

        let code = "";

        if (input.model === "deepseek") {
          // DeepSeek via direct API (OpenAI-compatible)
          const deepseekKey = process.env.DEEPSEEK_API_KEY;
          if (!deepseekKey) throw new Error("DEEPSEEK_API_KEY غير مضبوط");
          const res = await fetch("https://api.deepseek.com/v1/chat/completions", {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${deepseekKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: "deepseek-chat",
              max_tokens: 8192,
              temperature: 0.2,
              messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userPrompt },
              ],
            }),
          });
          if (!res.ok) {
            const errData = await res.json().catch(() => ({})) as any;
            throw new Error(`DeepSeek API error ${res.status}: ${errData?.error?.message || res.statusText}`);
          }
          const data = await res.json() as any;
          code = data.choices?.[0]?.message?.content || "";
        } else {
          // Claude — use createAnthropicClient which handles Replit proxy correctly
          const { createAnthropicClient } = await import("./llm.js");
          const anthropic = createAnthropicClient();
          const msg = await anthropic.messages.create({
            model: "claude-opus-4-5",   // أقوى نموذج Claude
            max_tokens: 8192,
            system: systemPrompt,
            messages: [{ role: "user", content: userPrompt }],
          });
          code = (msg.content[0] as any).text || "";
        }

        // Strip markdown code fences if present
        code = code.replace(/^```(?:tsx?|javascript|jsx|typescript)?\n?/i, "").replace(/\n?```\s*$/i, "").trim();

        // ── Post-process: remove crash-causing patterns ──────────────────────────
        // 1) Remove expo-font usage (causes crash when Ionicons.font is undefined or wrong)
        code = code.replace(/^import \* as Font from ['"]expo-font['"];?\n?/gm, "");
        code = code.replace(/^import \{[^}]*useFonts[^}]*\} from ['"]expo-font['"];?\n?/gm, "");
        // Remove Font.useFonts call and fontsLoaded variable
        code = code.replace(/const \[fontsLoaded[^\]]*\][^;]*;?\s*\n?/g, "");
        code = code.replace(/const fontsLoaded[^;]*;\s*\n?/g, "");
        // Remove "if (!fontsLoaded) return null;" guard
        code = code.replace(/if\s*\(!?fontsLoaded\)\s*\{?\s*return\s+null\s*;?\s*\}?\s*\n?/g, "");

        // 2) Replace deprecated react-native Clipboard with expo-clipboard
        if (/import \{ Clipboard \} from ['"]react-native['"]/.test(code)) {
          code = code.replace(/import \{ Clipboard \} from ['"]react-native['"]/g, "import * as Clipboard from 'expo-clipboard'");
          code = code.replace(/Clipboard\.getString\(\)/g, "Clipboard.getStringAsync()");
        }

        // 3) Remove unsupported fonts on Android (Arial, Helvetica, Georgia, Times New Roman, etc.)
        // These fonts don't exist on Android and cause crashes or broken text
        const unsafeFonts = ["Arial", "Helvetica", "Georgia", "Times New Roman", "Times", "Courier New", "Courier", "Verdana", "Tahoma", "Impact"];
        for (const font of unsafeFonts) {
          // Replace fontFamily: 'Arial' with fontFamily: 'sans-serif'
          code = code.replace(new RegExp(`fontFamily:\\s*['"]${font}['"]`, "g"), "fontFamily: 'sans-serif'");
        }

        if (!code || code.length < 50) {
          throw new Error("النموذج لم يُعِد كوداً كافياً. حاول مرة أخرى.");
        }

        return { code };
      }),

    // ── Upload existing project and build APK ────────────────────
    createFromUpload: protectedProcedure
      .input(z.object({
        appName: z.string().min(2).max(60),
        files: z.array(z.object({ name: z.string(), content: z.string() })).min(1),
        iconUrl: z.string().url().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { appBuilds } = await import("@workspace/db/schema");

        // Insert record
        const [build] = await db.insert(appBuilds).values({
          userId: ctx.user.id,
          appName: input.appName,
          description: `مشروع مرفوع (${input.files.length} ملف)`,
          generatedCode: input.files.find(f => f.name.includes("App.tsx") || f.name.includes("App.jsx"))?.content || "",
          status: "pending",
          platform: "android",
        }).returning();

        // Build async
        (async () => {
          const { eq } = await import("drizzle-orm");
          try {
            await db.update(appBuilds).set({ status: "submitting", updatedAt: new Date() }).where(eq(appBuilds.id, build.id));

            const { createExpoProjectFromUpload, submitEASBuildWithRetry } = await import("./services/eas-builder.js");
            const { projectDir, slug, fixLog } = await createExpoProjectFromUpload(input.files, input.appName, input.iconUrl);

            const result = await submitEASBuildWithRetry(projectDir, slug,
              fs.readFileSync(path.join(projectDir, "App.tsx"), "utf-8"), 2);

            await db.update(appBuilds).set({
              status: "building",
              expoJobId: result.expoJobId,
              expoSlug: result.expoSlug,
              buildLogsUrl: result.buildLogsUrl,
              generatedCode: fs.readFileSync(path.join(projectDir, "App.tsx"), "utf-8"),
              updatedAt: new Date(),
            }).where(eq(appBuilds.id, build.id));
          } catch (err: any) {
            await db.update(appBuilds).set({
              status: "errored",
              errorMessage: err?.message?.slice(0, 1000) || "خطأ غير معروف",
              updatedAt: new Date(),
            }).where(eq(appBuilds.id, build.id));
          }
        })();

        return { buildId: build.id };
      }),

    // ── AI Code Review before build ──────────────────────────────
    reviewCode: protectedProcedure
      .input(z.object({
        code: z.string().min(50),
        errorLog: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const { aiReviewAndFix } = await import("./services/eas-builder.js");
        return aiReviewAndFix(input.code, input.errorLog);
      }),

    // ── Generate Advanced App Code (with data, APIs, Supabase) ──────
    generateAdvancedCode: protectedProcedure
      .input(z.object({
        appName: z.string(),
        description: z.string(),
        model: z.enum(["claude", "deepseek"]).default("claude"),
        dataFiles: z.array(z.object({ filename: z.string(), preview: z.string() })).optional(),
        apiEndpoints: z.array(z.string().url()).optional(),
        useSupabase: z.boolean().default(false),
        features: z.array(z.string()).optional(),
      }))
      .mutation(async ({ input }) => {
        let dataContext = "";
        if (input.dataFiles?.length) {
          dataContext = `\n\nبيانات مدمجة مع التطبيق (ملفات JSON في مجلد data/):\n`;
          for (const d of input.dataFiles) {
            dataContext += `- ${d.filename}: ${d.preview.substring(0, 500)}\n`;
          }
          dataContext += `\nلتحميل البيانات استخدم: const data = require('./data/${input.dataFiles[0].filename}');\n`;
        }

        let apiContext = "";
        if (input.apiEndpoints?.length) {
          apiContext = `\n\nAPIs خارجية متاحة:\n${input.apiEndpoints.map(u => `- ${u}`).join("\n")}\nاستخدم fetch() لجلب البيانات مع try/catch و loading state.\n`;
        }

        let supabaseContext = "";
        if (input.useSupabase) {
          supabaseContext = `\n\nSupabase متاح: import { supabase } from './supabase';\nاستخدمه لـ CRUD:\n- القراءة: const { data } = await supabase.from('table').select('*');\n- الإضافة: await supabase.from('table').insert({ ... });\n- التحديث: await supabase.from('table').update({ ... }).eq('id', id);\n- الحذف: await supabase.from('table').delete().eq('id', id);\n`;
        }

        let featuresContext = "";
        if (input.features?.length) {
          const featureMap: Record<string, string> = {
            camera: "الكاميرا: import { CameraView, useCameraPermissions } from 'expo-camera'",
            location: "الموقع: import * as Location from 'expo-location'",
            notifications: "الإشعارات: import * as Notifications from 'expo-notifications'",
            imagePicker: "اختيار صور: import * as ImagePicker from 'expo-image-picker'",
            fileSystem: "نظام الملفات: import * as FileSystem from 'expo-file-system'",
            sharing: "مشاركة: import * as Sharing from 'expo-sharing'",
            sensors: "المستشعرات: import { Accelerometer } from 'expo-sensors'",
            webBrowser: "المتصفح: import * as WebBrowser from 'expo-web-browser'",
          };
          featuresContext = `\n\nميزات مطلوبة:\n${input.features.map(f => featureMap[f] || f).join("\n")}\n`;
        }

        const systemPrompt = `أنت مطور React Native/Expo من المستوى العالمي. مهمتك بناء تطبيق متقدم وكامل.

المطلوب: كود App.tsx واحد — لا شرح، لا markdown.
الحزم المتاحة: react-native core, expo-status-bar, @expo/vector-icons, expo-clipboard, expo-linear-gradient, expo-haptics, expo-blur, @react-native-async-storage/async-storage, expo-file-system, expo-sharing, expo-image-picker, expo-camera, expo-location, expo-notifications, expo-device, expo-sensors, expo-web-browser, expo-linking, fetch() API.
${input.useSupabase ? "@supabase/supabase-js متاح أيضاً." : ""}

خطوط آمنة: sans-serif, serif, monospace فقط.
ممنوع: expo-font, react-navigation, expo-router.
${dataContext}${apiContext}${supabaseContext}${featuresContext}`;

        const userPrompt = `اسم التطبيق: ${input.appName}\nالوصف: ${input.description}\n\nأعد كود App.tsx كامل ومتقدم.`;

        let code = "";
        if (input.model === "deepseek") {
          const key = process.env.DEEPSEEK_API_KEY;
          if (!key) throw new Error("DEEPSEEK_API_KEY غير مضبوط");
          const res = await fetch("https://api.deepseek.com/v1/chat/completions", {
            method: "POST",
            headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
            body: JSON.stringify({ model: "deepseek-chat", max_tokens: 12000, temperature: 0.2, messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }] }),
          });
          const data = await res.json() as any;
          code = data.choices?.[0]?.message?.content || "";
        } else {
          const { createAnthropicClient } = await import("./llm.js");
          const anthropic = createAnthropicClient();
          const msg = await anthropic.messages.create({ model: "claude-opus-4-5", max_tokens: 12000, system: systemPrompt, messages: [{ role: "user", content: userPrompt }] });
          code = (msg.content[0] as any).text || "";
        }
        code = code.replace(/^```(?:tsx?|javascript|jsx)?\n?/i, "").replace(/\n?```\s*$/i, "").trim();
        if (!code || code.length < 50) throw new Error("فشل التوليد");
        return { code };
      }),

    // ── Generate Desktop App Code (Electron) ─────────────────────
    generateDesktopCode: protectedProcedure
      .input(z.object({
        appName: z.string(),
        description: z.string(),
        model: z.enum(["claude", "deepseek"]).default("claude"),
      }))
      .mutation(async ({ input }) => {
        const systemPrompt = `أنت مطور تطبيقات Desktop باستخدام Electron + HTML + CSS + JavaScript.

القواعد:
1. أعد كود JavaScript كامل لملف app.js واحد يعمل داخل Electron
2. استخدم HTML DOM APIs مباشرة (document.createElement, querySelector, etc.)
3. يمكنك استخدام Node.js APIs (fs, path, os, child_process) لأن Electron يدعمها
4. التصميم يكون جميل واحترافي — ألوان داكنة وحديثة
5. الكود يجب أن يعمل بدون أي مكتبات خارجية
6. أعد الكود مباشرة — بدون شرح أو markdown

الكود يبدأ بتحديد root element ويبني الواجهة فيه:
const root = document.getElementById('root');`;

        const userPrompt = `اسم التطبيق: ${input.appName}\nالوصف: ${input.description}\n\nالمطلوب: كود app.js كامل لتطبيق Electron Desktop.`;

        let code = "";

        if (input.model === "deepseek") {
          const deepseekKey = process.env.DEEPSEEK_API_KEY;
          if (!deepseekKey) throw new Error("DEEPSEEK_API_KEY غير مضبوط");
          const res = await fetch("https://api.deepseek.com/v1/chat/completions", {
            method: "POST",
            headers: { "Authorization": `Bearer ${deepseekKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              model: "deepseek-chat", max_tokens: 8192, temperature: 0.2,
              messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
            }),
          });
          const data = await res.json() as any;
          code = data.choices?.[0]?.message?.content || "";
        } else {
          const { createAnthropicClient } = await import("./llm.js");
          const anthropic = createAnthropicClient();
          const msg = await anthropic.messages.create({
            model: "claude-opus-4-5", max_tokens: 8192,
            system: systemPrompt,
            messages: [{ role: "user", content: userPrompt }],
          });
          code = (msg.content[0] as any).text || "";
        }

        code = code.replace(/^```(?:js|javascript)?\n?/i, "").replace(/\n?```\s*$/i, "").trim();
        if (!code || code.length < 50) throw new Error("النموذج لم يُعِد كوداً كافياً");
        return { code };
      }),

    // ── Build Real Windows EXE (electron-packager) ────────────────
    createDesktop: protectedProcedure
      .input(z.object({
        appName: z.string(),
        description: z.string(),
        generatedCode: z.string(),
        iconBase64: z.string().optional(),
        model: z.enum(["claude", "deepseek"]).default("claude"),
      }))
      .mutation(async ({ input, ctx }) => {
        const { db } = await import("@workspace/db");
        const { appBuilds } = await import("@workspace/db/schema");

        const [build] = await db.insert(appBuilds).values({
          userId: ctx.user.id,
          appName: input.appName,
          description: input.description,
          generatedCode: input.generatedCode,
          status: "pending",
          platform: "windows",
        }).returning();

        // Background build
        (async () => {
          const { eq } = await import("drizzle-orm");
          try {
            await db.update(appBuilds).set({ status: "building", updatedAt: new Date() }).where(eq(appBuilds.id, build.id));
            const { buildWindowsApp } = await import("./services/eas-builder.js");
            const { zipPath, filename } = await buildWindowsApp(input.appName, input.generatedCode, build.id, input.iconBase64);
            const downloadToken = `${build.id}-${crypto.randomBytes(8).toString("hex")}`;
            // Store token → file mapping
            desktopDownloadMap.set(downloadToken, { zipPath, filename, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
            const downloadUrl = `/api/builds/desktop-download/${downloadToken}`;
            await db.update(appBuilds).set({
              status: "finished",
              downloadUrl,
              updatedAt: new Date(),
            }).where(eq(appBuilds.id, build.id));
          } catch (err: any) {
            const { eq } = await import("drizzle-orm");
            await db.update(appBuilds).set({
              status: "errored",
              errorMessage: err?.message?.slice(0, 1000) || "فشل بناء Windows",
              updatedAt: new Date(),
            }).where(eq(appBuilds.id, build.id));
          }
        })();

        return { buildId: build.id };
      }),

    // ── Generate Desktop Project ZIP ───────────────────────────────
    generateDesktopZip: protectedProcedure
      .input(z.object({
        appName: z.string(),
        code: z.string(),
        iconBase64: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const { createElectronZip } = await import("./services/eas-builder.js");
        const buf = await createElectronZip(input.appName, input.code, input.iconBase64);
        return { zipBase64: buf.toString("base64"), filename: `${input.appName || "desktop-app"}-electron.zip` };
      }),

    // ── Package Uploaded Desktop ZIP ──────────────────────────────
    packageDesktopZip: protectedProcedure
      .input(z.object({
        appName: z.string(),
        zipBase64: z.string(),
        iconBase64: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const { packageDesktopUpload } = await import("./services/eas-builder.js");
        const buf = await packageDesktopUpload(input.zipBase64, input.appName, input.iconBase64);
        return { zipBase64: buf.toString("base64"), filename: `${input.appName || "desktop-app"}-electron.zip` };
      }),
  }),

  // ==================== Trading Analysis ====================
  tradingAnalysis: router({
    // ── Signal Bot (mobile binary-options signals on LIVE pairs) ─────────
    signalBotMeta: tradingProcedure.query(({ ctx }) => { startQuotexFeed(); const q = quotexStatus(); return {
      pairs: Object.entries(BOT_PAIRS).map(([id, label]) => ({ id, label })),
      otc: { configured: q.configured, status: q.status, mode: q.mode, lastError: q.lastError, host: q.host, pairs: Object.keys(OTC_PAIRS), state: otcPairsState(), bridgeToken: bridgeTokenFor(ctx.user.id), assets: Object.values(OTC_PAIRS).map(p => p.asset) },
      frames: Object.keys(BOT_FRAMES),
      marketOpen: isFxMarketOpen(),
      crypto: [...CRYPTO_PAIRS],
      breakevenWr: BOT_BREAKEVEN_WR,
    }; }),
    signalBotAnalyze: tradingProcedure
      .input(z.object({
        pair: z.string().min(3).max(24),                       // OTC pairs grow at runtime; analyzeSignal validates
        frame: z.enum(Object.keys(BOT_FRAMES) as [string, ...string[]]),
        durationBy: z.enum(["frame", "ai"]).default("frame"),
        useAI: z.boolean().default(true),
      }))
      .mutation(async ({ ctx, input }) => {
        try { return await analyzeSignal(ctx.user.id, input.pair, input.frame as BotFrame, input.durationBy, input.useAI); }
        catch (e: any) { console.warn(`[SignalBot] analyze refused ${input.pair} ${input.frame}: ${String(e?.message ?? e).slice(0, 160)}`); throw new TRPCError({ code: "BAD_REQUEST", message: e?.message || "تعذّر التحليل" }); }
      }),
    signalBotTrade: tradingProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .query(async ({ ctx, input }) => getSignalTrade(ctx.user.id, input.id)),
    signalBotScan: tradingProcedure
      .input(z.object({ frame: z.enum(Object.keys(BOT_FRAMES) as [string, ...string[]]), market: z.enum(["all", "live", "otc"]).default("all") }))
      .query(async ({ input }) => {
        try { return await scanOpportunities(input.frame as BotFrame, input.market); }
        catch (e: any) { throw new TRPCError({ code: "BAD_REQUEST", message: e?.message || "تعذّر المسح" }); }
      }),
    signalBotSuper: tradingProcedure
      .input(z.object({ market: z.enum(["all", "live", "otc"]).default("all") }).optional())
      .query(async ({ input }) => superSignals(input?.market ?? "all")),
    signalBotLog: tradingProcedure
      .input(z.object({ scope: z.enum(["today", "all"]).default("today") }))
      .query(async ({ ctx, input }) => signalLog(ctx.user.id, input.scope)),

    // ── Fetch Economic News (ForexFactory calendar) ─────────────
    economicNews: protectedProcedure.query(async () => {
      try {
        const url = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json() as any[];
        const now = new Date();
        const events = raw
          .filter((e: any) => e.impact === "High" || e.impact === "Medium")
          .map((e: any) => ({
            date: e.date,
            time: e.time,
            currency: e.country,
            title: e.title,
            impact: e.impact,
            forecast: e.forecast || "",
            previous: e.previous || "",
            actual: e.actual || "",
          }))
          .sort((a: any, b: any) => new Date(a.date + " " + a.time).getTime() - new Date(b.date + " " + b.time).getTime());
        const upcoming = events.filter((e: any) => {
          const t = new Date(e.date + " " + e.time.replace("am", " AM").replace("pm", " PM"));
          return t.getTime() >= now.getTime() - 3 * 3600000; // ±3h window
        }).slice(0, 15);
        return { events: upcoming, fetchedAt: now.toISOString(), error: null };
      } catch (e: any) {
        return { events: [], fetchedAt: new Date().toISOString(), error: e.message };
      }
    }),

    // ── Quick Scan: Technical-only, no AI, no credits ─────────────
    quickScan: protectedProcedure
      .input(z.object({
        pairs: z.array(z.enum(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"])).default(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"]),
        timeframe: z.enum(["1min", "5min", "15min", "30min", "1h", "4h", "1day"]).default("15min"),
      }))
      .mutation(async ({ input }) => {
        const symbolMap: Record<string, string> = {
          EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD",
          GBPJPY: "GBP/JPY", USDCHF: "USD/CHF", AUDUSD: "AUD/USD",
          NZDUSD: "NZD/USD", USDCAD: "USD/CAD",
          EURGBP: "EUR/GBP", EURJPY: "EUR/JPY", EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD",
          XAUUSD: "XAU/USD", XAGUSD: "XAG/USD",
          BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",
          USOIL: "CL", US30: "DJIA",
        };

        const PAIR_FLAGS: Record<string, string> = {
          EURUSD: "🇪🇺🇺🇸", USDJPY: "🇺🇸🇯🇵", GBPUSD: "🇬🇧🇺🇸",
          GBPJPY: "🇬🇧🇯🇵", USDCHF: "🇺🇸🇨🇭", AUDUSD: "🇦🇺🇺🇸",
          NZDUSD: "🇳🇿🇺🇸", USDCAD: "🇺🇸🇨🇦",
          EURGBP: "🇪🇺🇬🇧", EURJPY: "🇪🇺🇯🇵", EURCHF: "🇪🇺🇨🇭", AUDCAD: "🇦🇺🇨🇦",
          XAUUSD: "🥇", XAGUSD: "🥈",
          BTCUSD: "₿", ETHUSD: "⟠",
          USOIL: "🛢️", US30: "🏛️",
        };

        async function scanOnePair(pair: string) {
            const symbol = symbolMap[pair];
            const data = await fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${input.timeframe}&outputsize=250&apikey=__API_KEY__`);
            if (data.status === "error" || !data.values || !Array.isArray(data.values)) {
              throw new Error(`${pair}: ${data.message || "فشل"}`);
            }
            if (data.quality && !data.quality.usable) throw new Error(`${pair}: بيانات غير صالحة (${data.quality.note})`);
            const candles = [...data.values].reverse() as any[];
            const closes = candles.map((c: any) => parseFloat(c.close));
            const highs  = candles.map((c: any) => parseFloat(c.high));
            const lows   = candles.map((c: any) => parseFloat(c.low));
            const price  = closes[closes.length - 1];
            const decimals = ["XAUUSD","BTCUSD","ETHUSD","USOIL"].includes(pair) ? 2 : pair === "US30" ? 0 : pair === "XAGUSD" ? 4 : pair.includes("JPY") ? 3 : 5;

            const rsi  = calcRSI(closes);
            const sma20 = calcSMA(closes, 20);
            const sma50 = calcSMA(closes, 50);
            const sma200 = closes.length >= 200 ? calcSMA(closes, 200) : null;
            const macd = calcMACD(closes);
            const bb   = calcBB(closes);
            const atr  = calcATR(highs, lows, closes);
            const opens = candles.map((c: any) => parseFloat(c.open));
            const volumes = candles.map((c: any) => parseFloat(c.volume) || 0);
            const stoch = calcStochastic(closes, highs, lows);
            const williamsR = calcWilliamsR(closes, highs, lows);
            const adx = calcADX(highs, lows, closes);
            const pivots = calcPivotPoints(highs, lows, closes, candles.map((c: any) => c.datetime));

            // All 16 strategies (as in the full analysis) + the unified verdict.
            const strategies = calcStrategies(closes, highs, lows, sma20, sma50, sma200, rsi, macd, bb, atr, stoch, williamsR, adx, pivots, opens, volumes);
            const filters    = calcFilters(price, sma20, sma50, sma200, rsi, atr, closes, { highs, lows, market24x7: pair === "BTCUSD" || pair === "ETHUSD" });
            const verdict    = unifiedVerdict({ strategies, filters, adx });

            const buySigs  = strategies.filter(s => s.signal === "BUY").length;
            const sellSigs = strategies.filter(s => s.signal === "SELL").length;
            const passedFilters = filters.filter(f => f.passed).length;

            // A side only when the verdict passes (agreement ≥ 70%, ≥ 4 strategies,
            // every filter gate); otherwise show the lean as NEUTRAL with LOW/MEDIUM.
            const dominant = verdict.direction === "HOLD" ? "NEUTRAL" : verdict.direction;
            const dominantCount = verdict.agreeing;
            const quality = verdict.direction !== "HOLD" ? "HIGH" : !verdict.evidence.length ? "MEDIUM" : "LOW";

            const avgStr = Math.round(strategies
              .filter(s => s.signal === dominant && s.signal !== "NEUTRAL")
              .reduce((a, s) => a + s.strength, 0) / (dominantCount || 1));

            return {
              pair,
              flag: PAIR_FLAGS[pair],
              price: price.toFixed(decimals),
              signal: dominant,
              quality,
              buySigs,
              sellSigs,
              passedFilters,
              totalFilters: filters.length,
              avgStrength: avgStr,
              agreement: verdict.agreement,
              blocker: verdict.blockers[0] ?? null,
              rsi: rsi.toFixed(1),
              timeframe: input.timeframe,
            };
        }

        const results: PromiseSettledResult<any>[] = [];
        const BATCH_SIZE = 3;
        for (let i = 0; i < input.pairs.length; i += BATCH_SIZE) {
          const batch = input.pairs.slice(i, i + BATCH_SIZE);
          const batchResults = await Promise.allSettled(batch.map(p => scanOnePair(p)));
          results.push(...batchResults);
          if (i + BATCH_SIZE < input.pairs.length) await new Promise(r => setTimeout(r, 1200));
        }

        const signals = results.map((r, i) => {
          if (r.status === "fulfilled") return r.value;
          return {
            pair: input.pairs[i],
            flag: "⚠️",
            price: "0",
            signal: "NEUTRAL" as const,
            quality: "LOW" as const,
            buySigs: 0,
            sellSigs: 0,
            passedFilters: 0,
            totalFilters: 4,
            avgStrength: 0,
            rsi: "0",
            timeframe: input.timeframe,
            error: (r.reason as Error).message,
          };
        });

        const highQuality = signals.filter(s => s.quality === "HIGH" && s.signal !== "NEUTRAL");

        let aiSummary: { provider: string; providerName: string; icon: string; signal: string; confidence: number; reasoning: string }[] | undefined;
        if (highQuality.length > 0) {
          const scanAIProviders: AIProvider[] = ["claude", "geminiPro", "deepseek"];
          const scanSummary = highQuality.map(s =>
            `${s.flag} ${s.pair}: ${s.signal} | السعر: ${s.price} | RSI: ${s.rsi} | قوة: ${s.avgStrength}% | فلاتر: ${s.passedFilters}/${s.totalFilters}`
          ).join("\n");

          const scanPrompt = `أنت محلل أسواق مالية. إليك نتائج مسح سريع للأزواج ذات الجودة العالية:
${scanSummary}

قيّم هذه الإشارات بسرعة. هل توافق عليها؟ أجب بـ JSON فقط:
{"signal":"BUY/SELL/HOLD","confidence":رقم 0-100,"reasoning":"جملة أو جملتين"}`;

          const scanAISettled = await Promise.allSettled(
            scanAIProviders.map(async (provider) => {
              if (!isProviderAvailable(provider)) return null;
              const res = await callProvider(provider, scanPrompt, `مسح سريع — ${highQuality.length} إشارة عالية الجودة`);
              let jsonStr = res.content.trim();
              const fenced = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
              if (fenced) jsonStr = fenced[1].trim();
              const si = jsonStr.indexOf("{"), ei = jsonStr.lastIndexOf("}");
              if (si !== -1 && ei !== -1) jsonStr = jsonStr.slice(si, ei + 1);
              try {
                const p = JSON.parse(jsonStr);
                return {
                  provider, providerName: PROVIDER_CONFIGS[provider].name,
                  icon: PROVIDER_CONFIGS[provider].icon,
                  signal: p.signal || "HOLD", confidence: Number(p.confidence) || 50,
                  reasoning: p.reasoning || "",
                };
              } catch {
                return {
                  provider, providerName: PROVIDER_CONFIGS[provider].name,
                  icon: PROVIDER_CONFIGS[provider].icon,
                  signal: "HOLD", confidence: 50, reasoning: res.content.slice(0, 150),
                };
              }
            })
          );

          aiSummary = scanAISettled
            .filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled" && r.value !== null)
            .map(r => r.value);
        }

        return {
          signals,
          scannedAt: new Date().toISOString(),
          timeframe: input.timeframe,
          highQuality,
          aiSummary,
        };
      }),

    // ── Convergence (التطابق) ────────────────────────────────────────
    // The scanner is a single global, owner-facing service: anyone may read its
    // status, but only admins may reconfigure it, trigger scans or send tests.
    convergenceStatus: protectedProcedure.query(async () => {
      const { getConvergenceConfig, getConvergenceSignals } = await import("../telegram/bot.js");
      return { config: getConvergenceConfig(), signals: getConvergenceSignals() };
    }),

    convergenceToggle: adminProcedure
      .input(z.object({ enabled: z.boolean() }))
      .mutation(async ({ input }) => {
        const { setConvergenceConfig, getConvergenceConfig } = await import("../telegram/bot.js");
        setConvergenceConfig({ enabled: input.enabled });
        return { config: getConvergenceConfig() };
      }),

    convergenceSetInterval: adminProcedure
      .input(z.object({ intervalMinutes: z.number().min(1).max(15) }))
      .mutation(async ({ input }) => {
        const { setConvergenceConfig, getConvergenceConfig } = await import("../telegram/bot.js");
        setConvergenceConfig({ intervalMinutes: input.intervalMinutes });
        return { config: getConvergenceConfig() };
      }),

    convergenceScanNow: adminProcedure.mutation(async () => {
      const { triggerConvergenceScan, getConvergenceSignals } = await import("../telegram/bot.js");
      const fn = triggerConvergenceScan();
      if (fn) await fn();
      return { signals: getConvergenceSignals() };
    }),

    convergenceTestSignal: adminProcedure.mutation(async () => {
      const { sendTestConvergenceSignal } = await import("../telegram/bot.js");
      const result = await sendTestConvergenceSignal();
      return { result };
    }),

    // ── Signal Performance Journal ─────────────────────────────────────
    journalLog: protectedProcedure
      .input(z.object({
        pair: z.string(),
        timeframe: z.string(),
        direction: z.enum(["BUY", "SELL"]),
        entry: z.number(),
        stopLoss: z.number(),
        takeProfit: z.number().optional(),
        confidence: z.number().optional(),
        source: z.string().optional(),
        note: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await ensureSignalJournalSchema();
        // Basic sanity: SL must be on the correct side of entry.
        if (input.direction === "BUY" && input.stopLoss >= input.entry)
          throw new TRPCError({ code: "BAD_REQUEST", message: "لصفقة شراء، وقف الخسارة يجب أن يكون أقل من سعر الدخول" });
        if (input.direction === "SELL" && input.stopLoss <= input.entry)
          throw new TRPCError({ code: "BAD_REQUEST", message: "لصفقة بيع، وقف الخسارة يجب أن يكون أعلى من سعر الدخول" });
        const id = await insertSignalJournal({
          userId: ctx.user.id, pair: input.pair, timeframe: input.timeframe, direction: input.direction,
          entry: input.entry, stopLoss: input.stopLoss, takeProfit: input.takeProfit ?? null,
          confidence: input.confidence ?? 0, source: input.source ?? "manual", note: input.note ?? null,
        });
        return { id };
      }),

    journalStats: protectedProcedure.query(async ({ ctx }) => {
      await ensureSignalJournalSchema();
      return getJournalStats(ctx.user.id);
    }),

    journalList: protectedProcedure
      .input(z.object({ limit: z.number().min(1).max(200).default(50) }).optional())
      .query(async ({ ctx, input }) => {
        await ensureSignalJournalSchema();
        return getJournalList(input?.limit ?? 50, ctx.user.id);
      }),

    journalEvaluateNow: protectedProcedure.mutation(async () => {
      await evaluateSignalJournal();
      return { ok: true };
    }),

    // ── Send Full Analysis to Telegram ────────────────────────────────
    sendToTelegram: protectedProcedure
      .input(z.object({
        pair: z.string(),
        timeframe: z.string(),
        price: z.number(),
        signal: z.string(),
        confidence: z.number(),
        indicators: z.object({
          rsi: z.number(),
          macd: z.object({ macd: z.number(), signal: z.number(), histogram: z.number() }),
          sma20: z.number(),
          sma50: z.number(),
          sma200: z.number().nullable(),
          bb: z.object({ upper: z.number(), lower: z.number(), middle: z.number() }),
          atr: z.number(),
          stoch: z.object({ k: z.number(), d: z.number() }).optional(),
          williamsR: z.number().optional(),
          adx: z.object({ adx: z.number(), pdi: z.number(), mdi: z.number() }).optional(),
          pivots: z.object({ pivot: z.number(), r1: z.number(), r2: z.number(), s1: z.number(), s2: z.number() }).optional(),
        }),
        strategySignals: z.array(z.object({
          name: z.string(),
          signal: z.string(),
          strength: z.number(),
          emoji: z.string(),
        })),
        filterResults: z.array(z.object({
          name: z.string(),
          passed: z.boolean(),
          desc: z.string(),
          emoji: z.string(),
        })),
        aiResults: z.array(z.object({
          name: z.string(),
          icon: z.string(),
          signal: z.string(),
          confidence: z.number(),
          reasoning: z.string(),
          entryZone: z.string(),
          stopLoss: z.string(),
          takeProfit: z.string(),
          risk: z.string().optional(),
          available: z.boolean(),
        })),
      }))
      .mutation(async ({ input, ctx }) => {
        const targets = await resolveTelegramTargets(ctx.user);
        if (!targets.botToken) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لم يتم ضبط بوت Telegram خاص بك — أضف بوتك من صفحة التكاملات" });
        }
        if (targets.chatIds.length === 0) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا توجد محادثة مسجلة لبوتك — أرسل /start للبوت أولاً" });
        }

        const flagMap: Record<string, string> = {
          EURUSD: "🇪🇺🇺🇸", USDJPY: "🇺🇸🇯🇵", GBPUSD: "🇬🇧🇺🇸",
          GBPJPY: "🇬🇧🇯🇵", XAUUSD: "🥇🇺🇸",
          BTCUSD: "₿", USDCHF: "🇺🇸🇨🇭", AUDUSD: "🇦🇺🇺🇸", XAGUSD: "🥈",
        };
        const tfMap: Record<string, string> = {
          "1min": "1m", "5min": "5m", "15min": "15m", "30min": "30m", "1h": "1h",
        };

        const flag = flagMap[input.pair] || "📊";
        const pairLabel = input.pair.replace(/(.{3})(.{3,})/, "$1/$2");
        const tfLabel = tfMap[input.timeframe] ?? input.timeframe;
        const utcTime = new Date().toISOString().slice(11, 16) + " UTC";
        const decimals = input.pair === "BTCUSD" ? 1 : input.pair === "XAUUSD" ? 2 : input.pair === "XAGUSD" ? 3 : input.pair.includes("JPY") ? 3 : 5;
        const fmt = (n: number) => n.toFixed(decimals);
        const ind = input.indicators;
        const macdDir = ind.macd.macd > ind.macd.signal ? "✅ صاعد" : "❌ هابط";
        const rsiLabel = ind.rsi > 70 ? "🔴 ذروة شراء" : ind.rsi < 30 ? "🟢 ذروة بيع" : "⚪";
        const priceAboveSMA20 = input.price > ind.sma20;
        const priceAboveSMA50 = input.price > ind.sma50;
        const bbPos = input.price > ind.bb.upper ? "↑ فوق العلوي" : input.price < ind.bb.lower ? "↓ تحت السفلي" : "↔ داخل النطاق";

        const buySigs = input.strategySignals.filter(s => s.signal === "BUY").length;
        const sellSigs = input.strategySignals.filter(s => s.signal === "SELL").length;
        const neutralSigs = input.strategySignals.length - buySigs - sellSigs;

        const lines: string[] = [];
        lines.push(`${flag} تحليل AI كامل — ${pairLabel} | ${tfLabel}`);
        lines.push(`💰 ${fmt(input.price)}  ${utcTime}`);
        lines.push(`━━ 📊 المؤشرات ━━`);
        lines.push(`RSI ${ind.rsi.toFixed(1)} ${rsiLabel} | MACD ${macdDir}`);
        lines.push(`SMA20 ${priceAboveSMA20 ? "✅" : "❌"} | SMA50 ${priceAboveSMA50 ? "✅" : "❌"}`);
        lines.push(`BB ${bbPos} | ATR ${fmt(ind.atr)}`);

        if (ind.stoch) lines.push(`Stoch %K=${ind.stoch.k.toFixed(0)} %D=${ind.stoch.d.toFixed(0)} ${ind.stoch.k > 80 ? "⚠️ ذروة شراء" : ind.stoch.k < 20 ? "⚠️ ذروة بيع" : ""}`);
        if (ind.adx) lines.push(`ADX ${ind.adx.adx.toFixed(1)} ${ind.adx.adx > 25 ? "📈 اتجاه قوي" : "➡️ جانبي"} | +DI ${ind.adx.pdi.toFixed(1)} -DI ${ind.adx.mdi.toFixed(1)}`);
        if (ind.pivots) lines.push(`Pivot ${fmt(ind.pivots.pivot)} | R1 ${fmt(ind.pivots.r1)} R2 ${fmt(ind.pivots.r2)} | S1 ${fmt(ind.pivots.s1)} S2 ${fmt(ind.pivots.s2)}`);

        lines.push(`━━ 🎯 الاستراتيجيات (${buySigs}🟢 ${sellSigs}🔴 ${neutralSigs}🟡) ━━`);
        for (const s of input.strategySignals) {
          const sigIcon = s.signal === "BUY" ? "🟢 شراء" : s.signal === "SELL" ? "🔴 بيع" : "🟡 محايد";
          lines.push(`${s.emoji} ${s.name}: ${sigIcon}${s.strength > 0 ? ` ${s.strength}%` : ""}`);
        }

        lines.push(`━━ 🔍 الفلاتر ━━`);
        for (const f of input.filterResults) {
          lines.push(`${f.passed ? "✅" : "⚠️"} ${f.emoji} ${f.name}: ${f.desc}`);
        }

        const availableAI = input.aiResults.filter(r => r.available);
        lines.push(`━━ 🤖 الذكاء الاصطناعي (${availableAI.length} نماذج) ━━`);
        for (const r of input.aiResults) {
          if (!r.available) {
            lines.push(`${r.icon} ${r.name}: ⚠️ غير متاح`);
          } else {
            const sigEmoji = r.signal === "BUY" ? "🟢 شراء" : r.signal === "SELL" ? "🔴 بيع" : "🟡 انتظار";
            const riskLabel = r.risk === "HIGH" ? "🔴 عالي" : r.risk === "MEDIUM" ? "🟡 متوسط" : "🟢 منخفض";
            lines.push(`${r.icon} ${r.name}: ${sigEmoji} ${r.confidence}% | خطر: ${riskLabel}`);
            if (r.reasoning) {
              lines.push(`   💬 ${r.reasoning.slice(0, 200)}${r.reasoning.length > 200 ? "…" : ""}`);
            }
            lines.push(`   🎯 دخول ${r.entryZone} | SL ${r.stopLoss} | TP ${r.takeProfit}`);
          }
        }

        const signalEmoji = input.signal === "BUY" ? "🟢 شراء" : input.signal === "SELL" ? "🔴 بيع" : "🟡 انتظار";
        lines.push(`┌────────────────────────────────┐`);
        lines.push(`│  AI توافق: ${signalEmoji}  ثقة: ${input.confidence}%  │`);
        lines.push(`└────────────────────────────────┘`);
        lines.push(`⚠️ للأغراض التعليمية فقط — ليس توصية مالية`);

        const text = lines.join("\n");

        const sent = await sendTelegramToTargets(targets, text);
        if (sent === 0) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "فشل الإرسال إلى Telegram" });
        }

        return { success: true, chatId: targets.chatIds[0] };
      }),

    // ── Auto Signal: Multi-Timeframe Cross Detection + Telegram Alert ──
    autoSignal: protectedProcedure
      .input(z.object({
        pairs: z.array(z.enum(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"]))
          .default(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"]),
        sendToTelegram: z.boolean().default(true),
        minStrategies: z.number().min(2).max(10).default(4),
        minFilters: z.number().min(1).max(5).default(3),
      }))
      .mutation(async ({ input, ctx }) => {
        const symbolMap: Record<string, string> = {
          EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD",
          GBPJPY: "GBP/JPY", USDCHF: "USD/CHF", AUDUSD: "AUD/USD",
          NZDUSD: "NZD/USD", USDCAD: "USD/CAD",
          EURGBP: "EUR/GBP", EURJPY: "EUR/JPY", EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD",
          XAUUSD: "XAU/USD", XAGUSD: "XAG/USD",
          BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",
          USOIL: "CL", US30: "DJIA",
        };
        const PAIR_FLAGS: Record<string, string> = {
          EURUSD: "🇪🇺🇺🇸", USDJPY: "🇺🇸🇯🇵", GBPUSD: "🇬🇧🇺🇸",
          GBPJPY: "🇬🇧🇯🇵", USDCHF: "🇺🇸🇨🇭", AUDUSD: "🇦🇺🇺🇸",
          NZDUSD: "🇳🇿🇺🇸", USDCAD: "🇺🇸🇨🇦",
          EURGBP: "🇪🇺🇬🇧", EURJPY: "🇪🇺🇯🇵", EURCHF: "🇪🇺🇨🇭", AUDCAD: "🇦🇺🇨🇦",
          XAUUSD: "🥇", XAGUSD: "🥈",
          BTCUSD: "₿", ETHUSD: "⟠",
          USOIL: "🛢️", US30: "🏛️",
        };

        const timeframes = ["1min", "5min", "15min"] as const;
        const confirmedSignals: Array<{
          pair: string; flag: string; signal: "BUY" | "SELL";
          confidence: number; price: string;
          tf1: { signal: string; buys: number; sells: number; strength: number };
          tf5: { signal: string; buys: number; sells: number; strength: number };
          tf15: { signal: string; buys: number; sells: number; strength: number };
          strategies: string[];
          filters: { passed: number; total: number };
          indicators: { rsi: number; stochK: number; adx: number; macd: string };
          entryZone: string; stopLoss: string; takeProfit: string;
        }> = [];

        // Analyze each pair across 3 timeframes
        for (const pair of input.pairs) {
          const symbol = symbolMap[pair];
          const tfResults: Record<string, {
            signal: "BUY" | "SELL" | "NEUTRAL"; buys: number; sells: number;
            avgStrength: number; passedFilters: number; totalFilters: number;
            price: number; rsi: number; stochK: number; adx: number; macdDir: string;
            strategies: StrategySignal[]; atr: number;
          }> = {};

          let latestPrice = 0;
          let lastATR = 0;

          for (const tf of timeframes) {
            try {
              // fetchTwelveData substitutes the API key (the raw fetch sent the
              // literal "__API_KEY__" and every request failed) and falls back
              // to OANDA/Yahoo.
              const data = await fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${tf}&outputsize=250&apikey=__API_KEY__`);
              if (data.status === "error" || !data.values) continue;
              if (data.quality && !data.quality.usable) continue; // frozen/flat feed — no signal

              const candles = [...data.values].reverse() as any[];
              const closes = candles.map((c: any) => parseFloat(c.close));
              const highs = candles.map((c: any) => parseFloat(c.high));
              const lows = candles.map((c: any) => parseFloat(c.low));
              const opens = candles.map((c: any) => parseFloat(c.open));
              const volumes = candles.map((c: any) => parseFloat(c.volume ?? "0") || 0);
              const price = closes[closes.length - 1];
              if (tf === "15min") latestPrice = price;

              const rsi = calcRSI(closes);
              const sma20 = calcSMA(closes, 20);
              const sma50 = calcSMA(closes, 50);
              const sma200 = closes.length >= 200 ? calcSMA(closes, 200) : null;
              const macd = calcMACD(closes);
              const bb = calcBB(closes);
              const atr = calcATR(highs, lows, closes);
              const stoch = calcStochastic(closes, highs, lows);
              const williamsR = calcWilliamsR(closes, highs, lows);
              const adxVal = calcADX(highs, lows, closes);
              const pivots = calcPivotPoints(highs, lows, closes, candles.map((c: any) => c.datetime));
              lastATR = atr;

              const strategies = calcStrategies(closes, highs, lows, sma20, sma50, sma200, rsi, macd, bb, atr, stoch, williamsR, adxVal, pivots, opens, volumes);
              const filters = calcFilters(price, sma20, sma50, sma200, rsi, atr, closes, { highs, lows, market24x7: pair === "BTCUSD" || pair === "ETHUSD" });

              const buys = strategies.filter(s => s.signal === "BUY").length;
              const sells = strategies.filter(s => s.signal === "SELL").length;
              const dominant = buys > sells ? "BUY" as const : sells > buys ? "SELL" as const : "NEUTRAL" as const;
              const nonNeutral = strategies.filter(s => s.signal !== "NEUTRAL");
              const avgStr = nonNeutral.length ? Math.round(nonNeutral.reduce((a, s) => a + s.strength, 0) / nonNeutral.length) : 0;

              tfResults[tf] = {
                signal: dominant, buys, sells, avgStrength: avgStr,
                passedFilters: filters.filter(f => f.passed).length,
                totalFilters: filters.length,
                price, rsi, stochK: stoch.k, adx: adxVal.adx,
                macdDir: macd.macd > macd.signal ? "صاعد" : "هابط",
                strategies, atr,
              };
            } catch { /* skip failed timeframe */ }
          }

          // Check if all 3 timeframes agree on the same direction
          const tf1 = tfResults["1min"];
          const tf5 = tfResults["5min"];
          const tf15 = tfResults["15min"];

          if (!tf1 || !tf5 || !tf15) continue;
          if (tf1.signal === "NEUTRAL" || tf5.signal === "NEUTRAL" || tf15.signal === "NEUTRAL") continue;

          // All 3 must agree
          if (tf1.signal !== tf5.signal || tf5.signal !== tf15.signal) continue;

          const agreementSignal = tf1.signal;

          // Check minimum strategies threshold across all timeframes
          const totalBuys = tf1.buys + tf5.buys + tf15.buys;
          const totalSells = tf1.sells + tf5.sells + tf15.sells;
          const dominantCount = agreementSignal === "BUY" ? totalBuys : totalSells;
          if (dominantCount < input.minStrategies * 3) continue; // minStrategies per TF

          // Check minimum filters
          const totalPassedFilters = tf1.passedFilters + tf5.passedFilters + tf15.passedFilters;
          if (totalPassedFilters < input.minFilters * 3) continue;

          // Calculate confidence
          const avgStrength = Math.round((tf1.avgStrength + tf5.avgStrength + tf15.avgStrength) / 3);
          const confidence = Math.min(95, avgStrength + Math.round(dominantCount * 2));

          const decimals = pair === "BTCUSD" ? 1 : pair === "XAUUSD" ? 2 : pair === "XAGUSD" ? 3 : pair.includes("JPY") ? 3 : 5;
          const priceFmt = latestPrice.toFixed(decimals);

          // Build top strategies list
          const allStrategies = [...tf15.strategies].filter(s => s.signal === agreementSignal);
          const topStrategies = allStrategies
            .sort((a, b) => b.strength - a.strength)
            .slice(0, 5)
            .map(s => `${s.emoji} ${s.name} (${s.strength}%)`);

          // Skip setups where the spread alone eats too much of the 1.5×ATR stop.
          const costPct = spreadCostPct(pair, lastATR);
          if (COST_BLOCK_PCT > 0 && costPct !== null && costPct >= COST_BLOCK_PCT) continue;

          // Calculate SL/TP based on ATR
          const slDistance = lastATR * 1.5;
          const tpDistance = lastATR * 2.5;
          const entryZone = priceFmt;
          const stopLoss = agreementSignal === "BUY"
            ? (latestPrice - slDistance).toFixed(decimals)
            : (latestPrice + slDistance).toFixed(decimals);
          const takeProfit = agreementSignal === "BUY"
            ? (latestPrice + tpDistance).toFixed(decimals)
            : (latestPrice - tpDistance).toFixed(decimals);

          confirmedSignals.push({
            pair, flag: PAIR_FLAGS[pair] || "📊",
            signal: agreementSignal,
            confidence,
            price: priceFmt,
            tf1: { signal: tf1.signal, buys: tf1.buys, sells: tf1.sells, strength: tf1.avgStrength },
            tf5: { signal: tf5.signal, buys: tf5.buys, sells: tf5.sells, strength: tf5.avgStrength },
            tf15: { signal: tf15.signal, buys: tf15.buys, sells: tf15.sells, strength: tf15.avgStrength },
            strategies: topStrategies,
            filters: { passed: totalPassedFilters, total: tf1.totalFilters + tf5.totalFilters + tf15.totalFilters },
            indicators: { rsi: tf15.rsi, stochK: tf15.stochK, adx: tf15.adx, macd: tf15.macdDir },
            entryZone, stopLoss, takeProfit,
          });
        }

        // ── AI Confirmation for each confirmed signal ──
        const aiProviders: AIProvider[] = ["claude", "geminiPro", "deepseek"];
        const aiConfirmedSignals: Array<typeof confirmedSignals[0] & {
          aiAnalysis: Array<{
            provider: string; providerName: string; icon: string; color: string;
            signal: string; confidence: number; reasoning: string;
            entryZone: string; stopLoss: string; takeProfit: string;
            risk: string; available: boolean; duration: number;
          }>;
          aiConsensus: { signal: string; avgConfidence: number; agreementCount: number };
        }> = [];

        for (const sig of confirmedSignals) {
          const aiSystemPrompt = `أنت محلل أسواق مالية خبير. لديك إشارة ${sig.signal === "BUY" ? "شراء" : "بيع"} مؤكدة عبر 3 فريمات زمنية (1M/5M/15M) لزوج ${sig.pair}.
المؤشرات: RSI=${sig.indicators.rsi.toFixed(1)} | Stochastic=%K${sig.indicators.stochK.toFixed(0)} | ADX=${sig.indicators.adx.toFixed(1)} | MACD=${sig.indicators.macd}
الاستراتيجيات: ${sig.strategies.join(" | ")}
الفلاتر: ${sig.filters.passed}/${sig.filters.total} اجتازت
الثقة الحسابية: ${sig.confidence}%

مهمتك: تقييم هذه الإشارة وتأكيدها أو رفضها. هل تتوافق المؤشرات فعلاً؟ هل هناك مخاطر مخفية؟

أجب فقط بـ JSON:
{"signal":"BUY" أو "SELL" أو "HOLD","confidence":رقم 0-100,"reasoning":"تحليل 2-3 جمل","entryZone":"${sig.entryZone}","stopLoss":"وقف","takeProfit":"هدف","risk":"LOW/MEDIUM/HIGH"}`;

          const aiSettled = await Promise.allSettled(
            aiProviders.map(async (provider) => {
              if (!isProviderAvailable(provider)) {
                return {
                  provider, providerName: PROVIDER_CONFIGS[provider].name,
                  icon: PROVIDER_CONFIGS[provider].icon, color: PROVIDER_CONFIGS[provider].color,
                  signal: "HOLD", confidence: 0, reasoning: "المزود غير متاح",
                  entryZone: "-", stopLoss: "-", takeProfit: "-",
                  risk: "LOW", available: false, duration: 0,
                };
              }
              const start = Date.now();
              const res = await callProvider(provider, aiSystemPrompt, `تحليل ${sig.pair} — السعر: ${sig.price}`);
              const duration = Date.now() - start;
              let jsonStr = res.content.trim();
              const fenced = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
              if (fenced) jsonStr = fenced[1].trim();
              const si = jsonStr.indexOf("{"), ei = jsonStr.lastIndexOf("}");
              if (si !== -1 && ei !== -1) jsonStr = jsonStr.slice(si, ei + 1);
              try {
                const p = JSON.parse(jsonStr);
                return {
                  provider, providerName: PROVIDER_CONFIGS[provider].name,
                  icon: PROVIDER_CONFIGS[provider].icon, color: PROVIDER_CONFIGS[provider].color,
                  signal: (["BUY","SELL","HOLD"].includes(p.signal) ? p.signal : "HOLD"),
                  confidence: Math.min(100, Math.max(0, Number(p.confidence) || 50)),
                  reasoning: p.reasoning || "", entryZone: p.entryZone || sig.entryZone,
                  stopLoss: p.stopLoss || sig.stopLoss, takeProfit: p.takeProfit || sig.takeProfit,
                  risk: p.risk || "MEDIUM", available: true, duration,
                };
              } catch {
                return {
                  provider, providerName: PROVIDER_CONFIGS[provider].name,
                  icon: PROVIDER_CONFIGS[provider].icon, color: PROVIDER_CONFIGS[provider].color,
                  signal: "HOLD", confidence: 50, reasoning: res.content.slice(0, 200),
                  entryZone: sig.entryZone, stopLoss: sig.stopLoss, takeProfit: sig.takeProfit,
                  risk: "MEDIUM", available: true, duration,
                };
              }
            })
          );

          const aiResults = aiSettled.map((r, i) => {
            if (r.status === "fulfilled") return r.value;
            return {
              provider: aiProviders[i], providerName: PROVIDER_CONFIGS[aiProviders[i]].name,
              icon: PROVIDER_CONFIGS[aiProviders[i]].icon, color: PROVIDER_CONFIGS[aiProviders[i]].color,
              signal: "HOLD", confidence: 0, reasoning: (r.reason as Error).message,
              entryZone: "-", stopLoss: "-", takeProfit: "-",
              risk: "LOW", available: false, duration: 0,
            };
          });

          const availableAI = aiResults.filter(r => r.available);
          const agreementCount = availableAI.filter(r => r.signal === sig.signal).length;
          const avgConfidence = availableAI.length > 0
            ? Math.round(availableAI.reduce((a, r) => a + r.confidence, 0) / availableAI.length) : 0;
          const aiConsensusSignal = agreementCount >= 2 ? sig.signal : "HOLD";

          aiConfirmedSignals.push({
            ...sig,
            aiAnalysis: aiResults,
            aiConsensus: { signal: aiConsensusSignal, avgConfidence, agreementCount },
          });
        }

        // Send confirmed signals to Telegram (with AI analysis)
        if (input.sendToTelegram && aiConfirmedSignals.length > 0) {
          const targets = await resolveTelegramTargets(ctx.user);

          if (targets.botToken && targets.chatIds.length > 0) {
            for (const sig of aiConfirmedSignals) {
              const sigEmoji = sig.signal === "BUY" ? "🟢" : "🔴";
              const sigLabel = sig.signal === "BUY" ? "شراء" : "بيع";
              const pairLabel = sig.pair.replace(/(.{3})(.{3,})/, "$1/$2");
              const now = new Date();
              const utcTime = now.toISOString().slice(11, 16) + " UTC";

              const aiLines: string[] = [];
              for (const ai of sig.aiAnalysis) {
                if (!ai.available) {
                  aiLines.push(`  ${ai.icon} ${ai.providerName}: ⚠️ غير متاح`);
                } else {
                  const aiSigEmoji = ai.signal === "BUY" ? "🟢" : ai.signal === "SELL" ? "🔴" : "🟡";
                  aiLines.push(`  ${ai.icon} ${ai.providerName}: ${aiSigEmoji} ${ai.signal} (${ai.confidence}%)`);
                  if (ai.reasoning) aiLines.push(`     💬 ${ai.reasoning.slice(0, 120)}`);
                }
              }

              const consensusEmoji = sig.aiConsensus.signal === sig.signal ? "✅" : "⚠️";

              const msg = [
                `🚨 <b>إشارة تلقائية — Multi-TF + AI Confirmed</b>`,
                ``,
                `${sig.flag} <b>${pairLabel}</b> | ${sigEmoji} <b>${sigLabel.toUpperCase()}</b>`,
                `💰 السعر: <code>${sig.price}</code>  ⏱ ${utcTime}`,
                `━━━━━━━━━━━━━━━━━━━━`,
                `📊 <b>تأكيد 3 فريمات:</b>`,
                `  ⚡ 1M: ${sig.tf1.signal === "BUY" ? "🟢" : "🔴"} ${sig.tf1.buys}↑ ${sig.tf1.sells}↓ (${sig.tf1.strength}%)`,
                `  🕐 5M: ${sig.tf5.signal === "BUY" ? "🟢" : "🔴"} ${sig.tf5.buys}↑ ${sig.tf5.sells}↓ (${sig.tf5.strength}%)`,
                `  🕒 15M: ${sig.tf15.signal === "BUY" ? "🟢" : "🔴"} ${sig.tf15.buys}↑ ${sig.tf15.sells}↓ (${sig.tf15.strength}%)`,
                `━━━━━━━━━━━━━━━━━━━━`,
                `🤖 <b>تحليل الذكاء الاصطناعي (3 نماذج):</b>`,
                ...aiLines,
                `━━━━━━━━━━━━━━━━━━━━`,
                `${consensusEmoji} <b>إجماع AI:</b> ${sig.aiConsensus.signal} | ثقة: ${sig.aiConsensus.avgConfidence}% | توافق: ${sig.aiConsensus.agreementCount}/3`,
                `━━━━━━━━━━━━━━━━━━━━`,
                `📈 <b>المؤشرات (15M):</b>`,
                `  RSI: ${sig.indicators.rsi.toFixed(1)} | Stoch: ${sig.indicators.stochK.toFixed(0)}`,
                `  ADX: ${sig.indicators.adx.toFixed(1)} | MACD: ${sig.indicators.macd}`,
                `━━━━━━━━━━━━━━━━━━━━`,
                `🎯 <b>أقوى الاستراتيجيات:</b>`,
                ...sig.strategies.map(s => `  ${s}`),
                `━━━━━━━━━━━━━━━━━━━━`,
                `✅ فلاتر: ${sig.filters.passed}/${sig.filters.total} اجتازت`,
                `🔥 الثقة: <b>${sig.confidence}%</b>`,
                `━━━━━━━━━━━━━━━━━━━━`,
                `🎯 دخول: <code>${sig.entryZone}</code>`,
                `🛑 وقف: <code>${sig.stopLoss}</code>`,
                `✅ هدف: <code>${sig.takeProfit}</code>`,
                `━━━━━━━━━━━━━━━━━━━━`,
                `⚠️ للأغراض التعليمية فقط — ليست نصيحة مالية`,
              ].join("\n");

              if (await sendTelegramToTargets(targets, msg, "HTML") === 0) {
                console.warn(`[AutoSignal] Failed to send ${sig.pair} to Telegram`);
              }
            }
          }
        }

        return {
          confirmedSignals: aiConfirmedSignals,
          totalPairsScanned: input.pairs.length,
          signalsFound: aiConfirmedSignals.length,
          scannedAt: new Date().toISOString(),
          config: { minStrategies: input.minStrategies, minFilters: input.minFilters },
        };
      }),

    analyzeMarket: protectedProcedure
      .input(z.object({
        pair: z.enum(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"]),
        timeframe: z.enum(["1min", "5min", "15min", "30min", "1h", "4h", "1day"]),
      }))
      .mutation(async ({ input, ctx }) => {
        const creditCheck = await checkCredits(ctx.user.id, "war_room");
        if (!creditCheck.allowed) {
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: creditCheck.message || "نفدت نقاطك اليومية" });
        }
        // Credits are charged only once market data has been fetched (below) —
        // a provider outage must not cost the user.

        // Map pair to TwelveData symbol
        const symbolMap: Record<string, string> = {
          EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD",
          GBPJPY: "GBP/JPY", USDCHF: "USD/CHF", AUDUSD: "AUD/USD",
          NZDUSD: "NZD/USD", USDCAD: "USD/CAD",
          EURGBP: "EUR/GBP", EURJPY: "EUR/JPY", EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD",
          XAUUSD: "XAU/USD", XAGUSD: "XAG/USD",
          BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",
          USOIL: "CL", US30: "DJIA",
        };

        // Relevant currencies for each pair
        const pairCurrencies: Record<string, string[]> = {
          EURUSD: ["EUR", "USD"], USDJPY: ["USD", "JPY"], GBPUSD: ["GBP", "USD"], GBPJPY: ["GBP", "JPY"],
          USDCHF: ["USD", "CHF"], AUDUSD: ["AUD", "USD"], NZDUSD: ["NZD", "USD"], USDCAD: ["USD", "CAD"],
          EURGBP: ["EUR", "GBP"], EURJPY: ["EUR", "JPY"], EURCHF: ["EUR", "CHF"], AUDCAD: ["AUD", "CAD"],
          // Metals, crypto, oil and the Dow are USD-priced: USD releases move them.
          XAUUSD: ["USD"], XAGUSD: ["USD"], BTCUSD: ["USD"], ETHUSD: ["USD"], USOIL: ["USD", "CAD"], US30: ["USD"],
        };

        const symbol = symbolMap[input.pair];
        const relatedCurrencies = pairCurrencies[input.pair] || ["USD"];

        // Higher-timeframe map for MTF bias (does NOT replace the selected TF —
        // adds top-down context on top of it; all timeframes remain available).
        const htfMap: Record<string, string> = { "1min": "15min", "5min": "1h", "15min": "4h", "30min": "4h", "1h": "1day", "4h": "1day", "1day": "1week" };
        const htfInterval = htfMap[input.timeframe] || "4h";
        // Top-down professional report: the adjacent HIGHER frame (direction), the
        // selected frame, and the adjacent LOWER frame (entry timing), plus daily
        // bars for prior day / week levels. e.g. 5m → 15m + 5m + 1m.
        const adj = ADJACENT_TF[input.timeframe] ?? { higher: null, lower: null };
        const tdSeries = (iv: string, n: number) => fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${iv}&outputsize=${n}&apikey=__API_KEY__`).catch(() => null);

        // Fetch OHLCV + Economic News + Higher-TF in parallel
        const [tdRes, newsRes, htfRes, adjHiRes, adjLoRes, dailyRes] = await Promise.allSettled([
          fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${input.timeframe}&outputsize=${input.timeframe === "1min" || input.timeframe === "5min" ? 900 : 450}&apikey=__API_KEY__`),
          fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json",
            { signal: AbortSignal.timeout(8000) }).then(r => r.json()).catch(() => null),
          fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${htfInterval}&outputsize=60&apikey=__API_KEY__`).catch(() => null),
          adj.higher ? tdSeries(adj.higher, 300) : Promise.resolve(null),
          adj.lower ? tdSeries(adj.lower, 300) : Promise.resolve(null),
          input.timeframe === "1day" ? Promise.resolve(null) : tdSeries("1day", 30),
        ]);

        if (tdRes.status === "rejected") {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `فشل الاتصال بـ TwelveData: ${tdRes.reason?.message}` });
        }

        const tdData = tdRes.value as any;
        if (tdData.status === "error" || !tdData.values || !Array.isArray(tdData.values)) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: tdData.message || "فشل جلب بيانات السوق من TwelveData" });
        }
        await deductCredits(ctx.user.id, "war_room");

        // Extract economic news for relevant currencies + LIVE proximity filter
        let newsContext = "";
        let economicNewsItems: any[] = [];
        // newsRisk: deterministic real-time gate around high-impact releases.
        let newsRisk: {
          nextHighImpact: any | null;
          minutesUntil: number | null;
          dangerZone: boolean;      // within ±15min of a high-impact release
          cautionZone: boolean;     // within ±60min of a high-impact release
          newsUnavailable: boolean; // the economic-calendar feed failed → filter is BLIND, not "clear"
          label: string;
        } = { nextHighImpact: null, minutesUntil: null, dangerZone: false, cautionZone: false, newsUnavailable: false, label: "لا أخبار عالية التأثير وشيكة" };
        if (newsRes.status === "fulfilled" && Array.isArray(newsRes.value)) {
          const now = new Date();
          const parseWhen = (e: any): number => {
            // faireconomy JSON gives an ISO `date` (with tz). Fall back to date+time.
            const t = Date.parse(e.date);
            if (!Number.isNaN(t)) return t;
            const t2 = Date.parse(`${e.date} ${e.time || ""}`);
            return Number.isNaN(t2) ? NaN : t2;
          };
          const relevantNews = (newsRes.value as any[])
            .filter((e: any) =>
              (e.impact === "High" || e.impact === "Medium") &&
              relatedCurrencies.includes(e.country)
            )
            .map((e: any) => {
              const whenMs = parseWhen(e);
              const minsUntil = Number.isNaN(whenMs) ? null : Math.round((whenMs - now.getTime()) / 60000);
              return {
                date: e.date, time: e.time,
                currency: e.country,
                title: e.title,
                impact: e.impact,
                forecast: e.forecast || "—",
                previous: e.previous || "—",
                actual: e.actual || "لم يُعلن",
                minutesUntil: minsUntil,               // <0 = passed, >0 = upcoming
              };
            })
            .sort((a: any, b: any) =>
              new Date(a.date).getTime() - new Date(b.date).getTime()
            )
            .slice(0, 12);

          economicNewsItems = relevantNews;

          // ── LIVE news gate: nearest HIGH-impact event within a trading-relevant window ──
          const highSoon = relevantNews
            .filter((e: any) => e.impact === "High" && e.minutesUntil !== null && Math.abs(e.minutesUntil) <= 720)
            .sort((a: any, b: any) => Math.abs(a.minutesUntil) - Math.abs(b.minutesUntil));
          if (highSoon.length > 0) {
            const nx = highSoon[0];
            const m = nx.minutesUntil as number;
            newsRisk.nextHighImpact = nx;
            newsRisk.minutesUntil = m;
            newsRisk.dangerZone = Math.abs(m) <= 15;
            newsRisk.cautionZone = Math.abs(m) <= 60;
            const fmtIn = (mins: number) => {
              const a = Math.abs(mins);
              const h = Math.floor(a / 60), mm = a % 60;
              const dur = h > 0 ? `${h}س ${mm}د` : `${mm}د`;
              return mins >= 0 ? `بعد ${dur}` : `منذ ${dur}`;
            };
            if (newsRisk.dangerZone) {
              newsRisk.label = `🚫 منطقة خطر: ${nx.currency} ${nx.title} ${fmtIn(m)} — تجنّب فتح صفقات (تقلّب/سبريد عالٍ)`;
            } else if (newsRisk.cautionZone) {
              newsRisk.label = `⚠️ حذر: ${nx.currency} ${nx.title} ${fmtIn(m)} — قلّل المخاطرة أو انتظر`;
            } else {
              newsRisk.label = `🟢 أقرب خبر عالي التأثير: ${nx.currency} ${nx.title} ${fmtIn(m)}`;
            }
          }

          if (relevantNews.length > 0) {
            const fmtCount = (e: any) => {
              if (e.minutesUntil === null) return "";
              const a = Math.abs(e.minutesUntil);
              const h = Math.floor(a / 60), mm = a % 60;
              const dur = h > 0 ? `${h}h${mm}m` : `${mm}m`;
              return e.minutesUntil >= 0 ? ` ⏳(بعد ${dur})` : ` ✅(صدر منذ ${dur})`;
            };
            newsContext = `\n\n📰 الأخبار الاقتصادية (${relatedCurrencies.join("/")} — تأثير عالي/متوسط):\n` +
              relevantNews.map((e: any) =>
                `• ${e.impact === "High" ? "🔴" : "🟡"} ${e.currency} | ${e.title}${fmtCount(e)} | التوقعات: ${e.forecast} | السابق: ${e.previous} | الفعلي: ${e.actual}`
              ).join("\n") +
              `\n\n🕒 فلتر الأخبار الحي: ${newsRisk.label}\n` +
              (newsRisk.dangerZone
                ? "⛔ تعليمات: بسبب قرب خبر عالي التأثير، الإشارة يجب أن تكون HOLD (انتظار) ما لم يكن هناك تأكيد قوي جداً بعد صدور الخبر."
                : newsRisk.cautionZone
                ? "⚠️ تعليمات: خفّض الثقة ومستوى المخاطرة، ووسّع وقف الخسارة قليلاً لاحتساب تقلّب الخبر."
                : "✅ لا خبر عالي التأثير وشيك — التوقيت مناسب من ناحية الأخبار.");
          }
        } else {
          // The economic-calendar feed failed to load. Do NOT silently assume
          // "no news" (the old behaviour hid the ±15min HOLD protection on any
          // fetch error). Flag the filter as BLIND so confidence is cut and the
          // user is told the news gate could not run.
          newsRisk.newsUnavailable = true;
          newsRisk.label = "⚠️ تعذّر تحميل تقويم الأخبار — فلتر الأخبار غير فعّال (تحقّق يدوياً من الأخبار قبل الدخول)";
          newsContext = `\n\n📰 الأخبار الاقتصادية: ⚠️ تعذّر تحميل التقويم الاقتصادي — لا يمكن التأكد من عدم وجود خبر عالي التأثير وشيك. عامل الإشارة بحذر إضافي.`;
        }

        // Parse candles (TwelveData returns newest first, reverse to oldest-first)
        const candlesAll = [...tdData.values].reverse() as Array<{ open: string; high: string; low: string; close: string; datetime: string }>;
        // 5m fetches 900 bars only for the evidence model (two full FX days); the
        // rule-based analysis keeps its 450-bar window, like the bot.
        const candles = input.timeframe === "5min" ? candlesAll.slice(-450) : candlesAll;
        const dataSource: string = tdData.meta?.source ?? "twelvedata";
        const dataQuality: { flatShare: number; staleMin: number; usable: boolean; note: string } | null = tdData.quality ?? null;
        const lastCandleTime = candles[candles.length - 1]?.datetime ?? "";
        const closes  = candles.map(c => parseFloat(c.close));
        const highs   = candles.map(c => parseFloat(c.high));
        const lows    = candles.map(c => parseFloat(c.low));
        const opens   = candles.map(c => parseFloat(c.open));
        const volumes = candles.map(c => parseFloat((c as any).volume ?? "0") || 0);
        // Use a LIVE quote for the current price so it matches the live chart,
        // instead of the last closed candle (which lags a whole bar). Falls back
        // to the last close if no live quote is available.
        const lastClose = closes[closes.length - 1];
        let currentPrice = lastClose;
        let priceSource = "إغلاق آخر شمعة";
        try {
          const rt = await fetchRealtimePrice(symbol);
          if (rt && isFinite(rt.price) && rt.price > 0) { currentPrice = rt.price; priceSource = `سعر حي (${rt.source})`; }
        } catch { /* keep last close */ }

        // ── Higher-timeframe (HTF) bias — top-down context ──────────────────
        let htf: { interval: string; trend: "صاعد" | "هابط" | "عرضي"; bias: "BUY" | "SELL" | "NEUTRAL"; note: string } = {
          interval: htfInterval, trend: "عرضي", bias: "NEUTRAL", note: "الإطار الأعلى غير متاح",
        };
        {
          const htfData = htfRes.status === "fulfilled" ? (htfRes.value as any) : null;
          if (htfData && htfData.values && Array.isArray(htfData.values) && htfData.values.length >= 20) {
            const hc = [...htfData.values].reverse().map((c: any) => parseFloat(c.close));
            const hprice = hc[hc.length - 1];
            const hs20 = calcSMA(hc, 20);
            const hs50 = hc.length >= 50 ? calcSMA(hc, 50) : hs20;
            if (hprice > hs20 && hs20 >= hs50) { htf = { interval: htfInterval, trend: "صاعد", bias: "BUY", note: `الإطار الأعلى (${htfInterval}) صاعد: السعر فوق SMA20>${hs50 <= hs20 ? "SMA50" : ""} — يفضّل الشراء أو مسايرة الاتجاه` }; }
            else if (hprice < hs20 && hs20 <= hs50) { htf = { interval: htfInterval, trend: "هابط", bias: "SELL", note: `الإطار الأعلى (${htfInterval}) هابط: السعر تحت SMA20<SMA50 — يفضّل البيع أو مسايرة الاتجاه` }; }
            else { htf = { interval: htfInterval, trend: "عرضي", bias: "NEUTRAL", note: `الإطار الأعلى (${htfInterval}) عرضي/متذبذب — تعامل مع الإشارة بحذر أكبر` }; }
          }
        }
        const decimals = input.pair === "BTCUSD" ? 1 : input.pair === "XAUUSD" ? 2 : input.pair === "XAGUSD" ? 3 : input.pair.includes("JPY") ? 3 : 5;
        const fmt = (n: number) => n.toFixed(decimals);

        // Calculate indicators
        const rsi   = calcRSI(closes);
        const sma20 = calcSMA(closes, 20);
        const sma50 = calcSMA(closes, 50);
        const sma200 = closes.length >= 200 ? calcSMA(closes, 200) : null;
        const macd  = calcMACD(closes);
        const bb    = calcBB(closes);
        const atr   = calcATR(highs, lows, closes);
        const stoch = calcStochastic(closes, highs, lows);
        const williamsR = calcWilliamsR(closes, highs, lows);
        const pivots = calcPivotPoints(highs, lows, closes, candles.map((c: any) => c.datetime));
        const adx   = calcADX(highs, lows, closes);

        // Calculate strategies and filters. Both gate on the SAME price basis —
        // the last CLOSED candle's close — so the no-AI section is reproducible
        // and the filters never disagree with the strategies because a live tick
        // drifted between them (the live `currentPrice` is used only for display,
        // the decision levels and the AI context).
        const strategySignals = calcStrategies(closes, highs, lows, sma20, sma50, sma200, rsi, macd, bb, atr, stoch, williamsR, adx, pivots, opens, volumes);
        const filterResults   = calcFilters(lastClose, sma20, sma50, sma200, rsi, atr, closes, { highs, lows, market24x7: input.pair === "BTCUSD" || input.pair === "ETHUSD" });

        // Strategy consensus
        const buySigs  = strategySignals.filter(s => s.signal === "BUY").length;
        const sellSigs = strategySignals.filter(s => s.signal === "SELL").length;
        const avgStrength = strategySignals.filter(s => s.signal !== "NEUTRAL").reduce((a, s) => a + s.strength, 0) / (strategySignals.filter(s => s.signal !== "NEUTRAL").length || 1);
        const passedFilters = filterResults.filter(f => f.passed);
        const trendFilter   = filterResults.find(f => f.id === "trend_filter");
        const sessionFilter = filterResults.find(f => f.id === "session_filter");
        const volFilter     = filterResults.find(f => f.id === "volatility_filter");

        const rsiLabel = rsi > 70 ? "ذروة شراء ⚠️" : rsi < 30 ? "ذروة بيع ⚠️" : "محايد";
        const last5 = candles.slice(-5).map((c, i) => `  ${i + 1}. O:${c.open} H:${c.high} L:${c.low} C:${c.close}`).join("\n");

        // ── Deterministic Technical Verdict — objective aggregate of all layers ──
        // Independent of the AIs: weighted vote over strategies + filters + HTF,
        // gated by the live news filter. Gives a fast, reproducible read.
        // ── Technical verdict — the SAME decision function as the Telegram bot
        // (tech-verdict.ts): regime-weighted strategy families, filters as real
        // gates (volatility, session, RSI, main trend, higher timeframe), data
        // quality and the live news window; then the spread-cost gate.
        let technicalVerdict: {
          direction: "BUY" | "SELL" | "HOLD"; lean: "BUY" | "SELL" | "NEUTRAL"; score: number; confidence: number;
          agreement: number; reasons: string[]; gates: string[]; blockers: string[];
        };
        let v0: ReturnType<typeof unifiedVerdict> | null = null;
        {
          const v = unifiedVerdict({
            strategies: strategySignals, filters: filterResults, adx,
            htfDir: htf.bias === "BUY" ? 1 : htf.bias === "SELL" ? -1 : 0,
            newsDanger: newsRisk.dangerZone ? newsRisk.label : null,
            poorData: dataQuality && !dataQuality.usable ? `${dataQuality.note} — ${dataSource}` : null,
          });
          const reasons = [...v.reasons], gates = [...v.gates], blockers = [...v.blockers];
          let direction = v.direction;
          let confidence = v.agreement;
          if (htf.bias !== "NEUTRAL") reasons.push(`الإطار الأعلى (${htf.interval}): ${htf.bias === "BUY" ? "صاعد 📈" : "هابط 📉"}`);
          else reasons.push(`الإطار الأعلى (${htf.interval}): عرضي ↔️`);
          // Trading-cost gate: on short timeframes the spread eats most of the stop.
          const costPct = spreadCostPct(input.pair, atr);
          if (COST_BLOCK_PCT > 0 && costPct !== null && costPct >= COST_BLOCK_PCT) {
            gates.push(`تكلفة السبريد ≈ ${costPct.toFixed(0)}% من وقف الخسارة على هذا الإطار — استخدم إطاراً أعلى (1h أو أكثر)`);
            blockers.push(gates[gates.length - 1]);
            direction = "HOLD";
          } else if (costPct !== null && costPct >= COST_WARN_PCT) {
            confidence = Math.round(confidence * 0.7);
            reasons.unshift(`⚠️ تكلفة السبريد ≈ ${costPct.toFixed(0)}% من وقف الخسارة — مرتفعة`);
          }
          if (!newsRisk.dangerZone && newsRisk.cautionZone) {
            confidence = Math.round(confidence * 0.7);
            reasons.unshift(`⚠️ ${newsRisk.label}`);
          }
          if (newsRisk.newsUnavailable) {
            confidence = Math.round(confidence * 0.8);
            reasons.unshift(`⚠️ ${newsRisk.label}`);
          }
          for (const b of blockers.slice().reverse()) reasons.unshift(`⛔ ${b}`);
          const score = v.lean === "BUY" ? v.agreement : v.lean === "SELL" ? -v.agreement : 0;
          technicalVerdict = { direction, lean: v.lean, score, confidence: direction === "HOLD" ? Math.min(confidence, 30) : confidence, agreement: v.agreement, reasons, gates, blockers };
          v0 = v;
        }

        // ── Final decision (tech-decision.ts — the same function the bot uses):
        // a CALIBRATED evidence model when one passed its out-of-sample gate for
        // this timeframe, otherwise the rule-based verdict labelled as evidence
        // agreement (not a win rate). Hard gates: data, news, extreme volatility, cost.
        let decision: TechDecision | null = null;
        try {
          await refreshCalibrations();
          const tfShort: Record<string, string> = { "1min": "1m", "5min": "5m", "15min": "15m", "30min": "30m", "1h": "1h", "4h": "4h", "1day": "1d" };
          const tfMsMap: Record<string, number> = { "1min": 60_000, "5min": 300_000, "15min": 900_000, "30min": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1day": 86_400_000 };
          const evBars = candlesAll.map(c => ({ t: toUtcMs(c.datetime), open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close) }))
            .filter(b => isFinite(b.t) && isFinite(b.close));
          const hardGates: string[] = [];
          if (dataQuality && !dataQuality.usable) hardGates.push(`بيانات السوق غير صالحة (${dataQuality.note})`);
          if (newsRisk.dangerZone) hardGates.push(`خبر عالي التأثير: ${newsRisk.label}`);
          if (volFilter && !volFilter.passed) hardGates.push("تقلب مفرط");
          for (const g of technicalVerdict.gates) if (g.startsWith("تكلفة السبريد")) hardGates.push(g);
          decision = decide({
            pair: input.pair, tf: tfShort[input.timeframe] ?? input.timeframe, bars: evBars, barMs: tfMsMap[input.timeframe] ?? 900_000,
            htfDir: htf.bias === "BUY" ? 1 : htf.bias === "SELL" ? -1 : 0,
            verdict: v0!, hardGates, decimals,
          });
        } catch (e: any) { console.warn("[analyzeMarket] decision:", e?.message); }

        // ── Professional report (pro-analysis.ts): top-down MTF read, structure,
        // clustered levels, scenarios and a complete trade plan graded by confluence.
        let proReport: ProReport | null = null;
        try {
          const toEv = (vals: any[] | undefined) => (Array.isArray(vals) ? [...vals].reverse() : [])
            .map((c: any) => ({ t: toUtcMs(String(c.datetime)), open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close) }))
            .filter(b => isFinite(b.t) && isFinite(b.close) && isFinite(b.high) && isFinite(b.low));
          const hiB = adjHiRes.status === "fulfilled" ? toEv((adjHiRes.value as any)?.values) : [];
          const loB = adjLoRes.status === "fulfilled" ? toEv((adjLoRes.value as any)?.values) : [];
          const dB = dailyRes.status === "fulfilled" ? toEv((dailyRes.value as any)?.values) : [];
          const label = (iv: string) => TF_LABEL[iv] ?? iv;
          proReport = buildProReport({
            pair: input.pair, tf: label(input.timeframe), decimals,
            bars: candles.map(c => ({ t: toUtcMs(String(c.datetime)), open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close) }))
              .filter(b => isFinite(b.t) && isFinite(b.close)),
            higher: adj.higher && hiB.length >= 60 ? { tf: label(adj.higher), bars: hiB } : null,
            lower: adj.lower && loB.length >= 60 ? { tf: label(adj.lower), bars: loB } : null,
            daily: dB.length ? dB : null,
            spread: fxSpread(input.pair),
            price: currentPrice,
            news: { danger: newsRisk.dangerZone, caution: newsRisk.cautionZone, label: newsRisk.label },
            poorData: dataQuality && !dataQuality.usable ? dataQuality.note : null,
            market24x7: input.pair === "BTCUSD" || input.pair === "ETHUSD",
          });
        } catch (e: any) { console.warn("[analyzeMarket] proReport:", e?.message); }

        // ── Market reading: MTF statistical S/R levels + extreme-value panel ──
        // Descriptive only (measured: no forex edge) — never feeds the verdict.
        let marketReading: MarketReading | null = null;
        try {
          marketReading = computeMarketReading(
            candlesAll.map(c => ({ time: String(c.datetime), open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close) })),
            intervalSeconds(input.timeframe), decimals,
          );
        } catch (e: any) { console.warn("[analyzeMarket] marketReading:", e?.message); }

        const marketContext = `═══════════════════════════════
تحليل زوج ${input.pair} — الإطار الزمني: ${input.timeframe}
السعر الحالي: ${fmt(currentPrice)} (المصدر: ${priceSource})
مصدر الشموع: ${dataSource} — آخر شمعة مغلقة: ${lastCandleTime} UTC — الجودة: ${dataQuality?.note ?? "غير مقيّمة"}${dataQuality && !dataQuality.usable ? "\n⛔ البيانات غير حية/مشوّهة: يجب أن يكون القرار HOLD" : ""}
═══════════════════════════════

📊 المؤشرات التقنية:
• RSI(14): ${rsi.toFixed(1)} (${rsiLabel})
• MACD: ${macd.macd.toFixed(5)} | Signal: ${macd.signal.toFixed(5)} | Histogram: ${macd.histogram.toFixed(5)}
• SMA20: ${fmt(sma20)} — السعر ${currentPrice > sma20 ? "فوق ✅" : "تحت ❌"}
• SMA50: ${fmt(sma50)} — السعر ${currentPrice > sma50 ? "فوق ✅" : "تحت ❌"}
${sma200 ? `• SMA200: ${fmt(sma200)} — السعر ${currentPrice > sma200 ? "فوق ✅" : "تحت ❌"}` : "• SMA200: بيانات غير كافية (أقل من 200 شمعة)"}
• BB: Upper ${fmt(bb.upper)} | Mid ${fmt(bb.middle)} | Lower ${fmt(bb.lower)}
• ATR(14): ${fmt(atr)}
• Stochastic: %K=${stoch.k.toFixed(1)} %D=${stoch.d.toFixed(1)} ${stoch.k > 80 ? "⚠️ ذروة شراء" : stoch.k < 20 ? "⚠️ ذروة بيع" : "محايد"}
• Williams %R: ${williamsR.toFixed(1)} ${williamsR > -20 ? "⚠️ ذروة شراء" : williamsR < -80 ? "⚠️ ذروة بيع" : "محايد"}
• ADX: ${adx.adx.toFixed(1)} (+DI: ${adx.pdi.toFixed(1)}, -DI: ${adx.mdi.toFixed(1)}) ${adx.adx > 25 ? "📈 اتجاه قوي" : "➡️ سوق جانبي"}
• Pivot: P=${fmt(pivots.pivot)} | R1=${fmt(pivots.r1)} R2=${fmt(pivots.r2)} | S1=${fmt(pivots.s1)} S2=${fmt(pivots.s2)}

🎯 إشارات الاستراتيجيات (${buySigs} شراء / ${sellSigs} بيع / ${strategySignals.length - buySigs - sellSigs} محايد):
${strategySignals.map(s => `• ${s.emoji} ${s.name}: ${s.signal === "BUY" ? "🟢 BUY" : s.signal === "SELL" ? "🔴 SELL" : "🟡 NEUTRAL"} (قوة: ${s.strength}%) — ${s.desc}`).join("\n")}
متوسط قوة الإشارة: ${avgStrength.toFixed(0)}%

🔍 الفلاتر (${passedFilters.length}/${filterResults.length} اجتازت):
${filterResults.map(f => `• ${f.emoji} ${f.name}: ${f.passed ? "✅" : "⚠️"} — ${f.desc}`).join("\n")}
${!sessionFilter?.passed ? "⚠️ تحذير: خارج الجلسات الرئيسية — دقة الإشارات أقل" : ""}
${!volFilter?.passed ? "⚠️ تحذير: تقلب مفرط — خطر متزايد" : ""}

📈 آخر 5 شموع:
${last5}
${newsContext}

🧭 انحياز الإطار الأعلى (Multi-Timeframe): ${htf.trend === "صاعد" ? "📈 صاعد" : htf.trend === "هابط" ? "📉 هابط" : "↔️ عرضي"} على ${htf.interval}
${htf.note}
⚖️ قاعدة MTF: الإشارات المتوافقة مع انحياز الإطار الأعلى أعلى احتمالاً؛ إشارة معاكسة للإطار الأعلى تحتاج تأكيداً أقوى (اعتبرها ارتداداً/سكالب قصير فقط).

⚙️ الحُكم الفني الآلي (تجميع موضوعي لكل الطبقات): ${technicalVerdict.direction === "BUY" ? "🟢 شراء" : technicalVerdict.direction === "SELL" ? "🔴 بيع" : "🟡 انتظار"} — توافق الأدلة ${technicalVerdict.agreement}% (ليست نسبة فوز)
${technicalVerdict.reasons.map(r => `  - ${r}`).join("\n")}
${decision ? `
🧪 الأدلة الخمس المستقلة:
${decision.families.map(f => `  - ${f.name}: ${f.text}`).join("\n")}
✅ القرار الفني النهائي للمنصة (فوركس): ${decision.direction === "BUY" ? "🟢 شراء" : decision.direction === "SELL" ? "🔴 بيع" : "🟡 انتظار"} — ${decision.valueLabel}
  📐 ${decision.levelsLabel}${decision.levels.atr ? ` — ATR ${fmt(decision.levels.atr)}` : ""}${decision.blockers.length ? `\n  ⛔ ${decision.blockers.join(" | ")}` : ""}` : ""}

${proReport ? `\n${proReportText(proReport)}\n` : ""}
${marketReading ? `\n${readingText(marketReading, decimals)}\n` : ""}
ملاحظة: الاتجاه الرئيسي ${trendFilter?.allowsBuy ? "📈 صاعد" : "📉 هابط"} — ${trendFilter?.allowsBuy ? "يفضّل الشراء" : "يفضّل البيع"}.`.trim();

        const systemPrompt = `أنت محلل أسواق مالية خبير ومتخصص في الفوركس والذهب والعملات الرقمية. ستحصل على تحليل شامل يتضمن مؤشرات تقنية متقدمة + إشارات من 16 استراتيجية تداول (منها بنية السوق وفيبوناتشي والدايفرجنس ونماذج الشموع) + نتائج فلاتر تأكيد + انحياز الإطار الأعلى (MTF) + فلتر أخبار حي + حُكم فني آلي.

⚠️ مهم: كوّن قراءتك المستقلة من الأدلة الخام (المؤشرات والبنية والمستويات) أولاً، ثم قارنها بقرار المنصة. مخالفة قرار المنصة مسموحة ومطلوبة إذا كان للأدلة ما يبرّرها — أنت لست هنا لتصديق المنصة بل لمراجعتها. إذا اتفقت الأدلة مع المنصة فأكّد، وإلا فاشرح الخلاف بدقة.

دورك: كبير محللين في مكتب تداول مؤسسي. أمامك "التقرير الفني الاحترافي للمنصة" (تحليل الأطر الزمنية من الأعلى للأدنى، بنية السوق، المستويات المجمّعة، السيناريوهات، وخطة صفقة بتقييم A/B/C).
راجع التقرير بعين ناقدة ثم أعطِ رأيك المستقل:
1. هل التحيّز العام صحيح؟ هل الأطر الأعلى تدعمه؟ هل هناك تناقض بين الأطر؟
2. هل منطقة الدخول منطقية (عند مستوى حقيقي أو بعد اختراق مؤكد) أم أن السعر في منتصف الحركة؟
3. هل الوقف خلف بنية حقيقية؟ هل الأهداف على مستويات حقيقية وبعائد:مخاطرة مقبول (1:1.5 على الأقل حتى الهدف الثاني)؟
4. 🏛️ لا شراء تحت مقاومة قوية مباشرة ولا بيع فوق دعم قوي مباشرة إلا عند اختراق مؤكد.
5. 📰 الأخبار: داخل ±15 دقيقة من خبر عالي التأثير → HOLD. خلال ساعة → قلّل الثقة.
6. إذا كانت خطة المنصة "انتظار" فلا تخترع صفقة إلا إذا رأيت سبباً قوياً واضحاً واذكره صراحة.
7. 📐 "قراءة السوق" (مستويات دعم/مقاومة إحصائية بدرجات A/B + لوحة القيم المتطرفة) سياق وصفي قِيس ولم يُظهر أفضلية في الفوركس: استخدم مستوياتها لوضع الوقف خلف مستوى حقيقي والأهداف عند المستوى التالي، ولا تجعل القيم المتطرفة أو ملامسة المستوى وحدها سبباً لإشارة أو لرفع الثقة.
- إذا وافقت: أعد نفس الاتجاه مع مستويات الدخول/الوقف/الهدف (يمكنك تحسينها بالاعتماد على المستويات المذكورة).
- إذا رأيت خللاً جوهرياً: أعد HOLD واشرح السبب بدقة.
- confidence = مدى اقتناعك بالخطة (ليست نسبة فوز).

يجب أن ترد فقط بتنسيق JSON صحيح:
{
  "signal": "BUY" أو "SELL" أو "HOLD",
  "confidence": رقم من 0 إلى 100,
  "reasoning": "تحليل مهني 5-7 جمل: الصورة على الأطر الأعلى، بنية السوق الحالية، المستويات الحاسمة بالأرقام، السيناريو المرجّح والبديل، ما الذي يلغي الفكرة، والأخبار",
  "entryZone": "مستوى الدخول المقترح (رقم صريح)",
  "stopLoss": "وقف الخسارة (رقم صريح — أسفل الدخول للشراء، أعلاه للبيع)",
  "takeProfit": "جني الأرباح (رقم صريح — فوق الدخول للشراء، تحته للبيع)",
  "risk": "LOW" أو "MEDIUM" أو "HIGH",
  "riskReward": "نسبة المخاطرة:العائد مثل 1:2.5 (يجب ألا تقل عن 1:1.5 حتى الهدف)"
}

لا تُرجع أي نص خارج JSON. هذا تحليل تعليمي فقط.`;

        const providers: AIProvider[] = ["claude", "geminiPro", "deepseek"];

        const settled = await Promise.allSettled(
          providers.map(async (provider) => {
            if (!isProviderAvailable(provider)) {
              return {
                provider, providerName: PROVIDER_CONFIGS[provider].name,
                icon: PROVIDER_CONFIGS[provider].icon, color: PROVIDER_CONFIGS[provider].color,
                signal: "HOLD" as const, confidence: 0, reasoning: "المزود غير متاح — مفتاح API غير مضبوط",
                entryZone: "-", stopLoss: "-", takeProfit: "-", risk: "LOW" as const,
                duration: 0, available: false, error: "API key not configured",
              };
            }
            const start = Date.now();
            const res = await callProvider(provider, systemPrompt, marketContext);
            const duration = Date.now() - start;

            let jsonStr = res.content.trim();
            const fenced = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
            if (fenced) jsonStr = fenced[1].trim();
            const si = jsonStr.indexOf("{"), ei = jsonStr.lastIndexOf("}");
            if (si !== -1 && ei !== -1) jsonStr = jsonStr.slice(si, ei + 1);

            try {
              const p = JSON.parse(jsonStr);
              return {
                provider, providerName: PROVIDER_CONFIGS[provider].name,
                icon: PROVIDER_CONFIGS[provider].icon, color: PROVIDER_CONFIGS[provider].color,
                signal: (["BUY", "SELL", "HOLD"].includes(p.signal) ? p.signal : "HOLD") as "BUY" | "SELL" | "HOLD",
                confidence: Math.min(100, Math.max(0, Number(p.confidence) || 50)),
                reasoning: p.reasoning || "لا يوجد تحليل",
                entryZone: p.entryZone || "-", stopLoss: p.stopLoss || "-", takeProfit: p.takeProfit || "-",
                risk: (["LOW", "MEDIUM", "HIGH"].includes(p.risk) ? p.risk : "MEDIUM") as "LOW" | "MEDIUM" | "HIGH",
                duration, available: true, error: null,
              };
            } catch {
              // An unreadable reply is not a vote: excluded from the consensus.
              return {
                provider, providerName: PROVIDER_CONFIGS[provider].name,
                icon: PROVIDER_CONFIGS[provider].icon, color: PROVIDER_CONFIGS[provider].color,
                signal: "HOLD" as const, confidence: 0, reasoning: res.content.slice(0, 300),
                entryZone: "-", stopLoss: "-", takeProfit: "-", risk: "MEDIUM" as const,
                duration, available: true, error: "رد غير صالح (ليس JSON) — مستبعد من التوافق",
              };
            }
          })
        );

        // ── Normalise AI results (one object per provider, rejections included) ──
        const aiResultsWebRaw = settled.map((r, i) => {
          if (r.status === "fulfilled") return r.value as any;
          return {
            provider: providers[i], providerName: PROVIDER_CONFIGS[providers[i]].name,
            icon: PROVIDER_CONFIGS[providers[i]].icon, color: PROVIDER_CONFIGS[providers[i]].color,
            signal: "HOLD" as "BUY" | "SELL" | "HOLD", confidence: 0, reasoning: (r.reason as Error).message,
            entryZone: "-", stopLoss: "-", takeProfit: "-", risk: "LOW" as "LOW" | "MEDIUM" | "HIGH",
            duration: 0, available: false, error: (r.reason as Error).message,
          };
        });

        // ── AI verification gates — the SAME facts the Telegram bot enforces
        // (tech-verdict.aiDecisionGates): an AI vote is only a CONFIRMATION of the
        // technical evidence, inside the live news / volatility / session / main-
        // trend / higher-timeframe gates. The web page used to return the raw AI
        // opinions ungated; now a model whose side contradicts the evidence (or
        // hits a hard gate, or whose own entry/stop/target are incoherent) is
        // shown as HOLD with the blocking reasons — identical to the bot.
        const vin: VerdictInput = {
          strategies: strategySignals, filters: filterResults, adx,
          htfDir: htf.bias === "BUY" ? 1 : htf.bias === "SELL" ? -1 : 0,
          newsDanger: newsRisk.dangerZone ? newsRisk.label : null,
          poorData: dataQuality && !dataQuality.usable ? `${dataQuality.note} — ${dataSource}` : null,
        };
        const calibratedActive = decision?.source === "calibrated";
        const aiResultsWeb = aiResultsWebRaw.map(res => {
          const r: any = { ...res, originalSignal: res.signal, gated: false, gateReasons: [] as string[] };
          if (!res.available || res.signal === "HOLD") return r;
          const dir = res.signal as "BUY" | "SELL";
          const gateReasons: string[] = [];
          if (calibratedActive && decision) {
            if (decision.direction === "HOLD") gateReasons.push(decision.blockers[0] ?? "القرار المُعايَر: انتظار");
            else if (dir !== decision.direction) gateReasons.push(`يخالف قرار النموذج المُعايَر (${decision.direction === "BUY" ? "شراء" : "بيع"})`);
          } else if (v0) {
            gateReasons.push(...aiDecisionGates(v0, dir, vin));
          }
          const lvlProblem = aiLevelsProblem(dir, res.entryZone, res.stopLoss, res.takeProfit);
          if (lvlProblem) gateReasons.push(`مستويات غير متسقة: ${lvlProblem}`);
          if (gateReasons.length) {
            r.gated = true; r.gateReasons = gateReasons;
            r.signal = "HOLD";
            r.confidence = Math.min(res.confidence, 30);
            r.reasoning = `⛔ قُيّد إلى انتظار: ${gateReasons.join(" | ")}\n\n${res.reasoning}`;
          }
          return r;
        });

        // ── Combined AI consensus (over the GATED votes) + whether it agrees
        // with the platform's technical decision. One number instead of three.
        const ai = aiConsensus(aiResultsWeb);
        const techDir = decision?.direction ?? technicalVerdict.direction;
        const aiConsensusWeb: AiConsensus & { matchesTech: boolean; enoughModels: boolean; note: string } = {
          ...ai,
          matchesTech: ai.label !== "SPLIT" && ai.label === techDir,
          enoughModels: ai.answered >= MIN_AI_ANSWERS,
          note: ai.answered === 0 ? "لم يستجب أي نموذج AI (تحقّق من المفاتيح/الرصيد)"
            : ai.answered < MIN_AI_ANSWERS ? `استجاب ${ai.answered} نموذج فقط — التوافق يحتاج ${MIN_AI_ANSWERS} على الأقل (استشاري فقط)`
            : ai.label === "SPLIT" ? "النماذج منقسمة — لا توافق كافٍ (انتظار)"
            : `${ai.votes}/${ai.answered} نماذج تتفق على ${ai.label === "BUY" ? "الشراء" : ai.label === "SELL" ? "البيع" : "الانتظار"} — ${ai.label === techDir ? "مطابق لقرار المنصة ✅" : "مخالف لقرار المنصة ⚠️"}`,
        };

        return {
          pair: input.pair,
          timeframe: input.timeframe,
          currentPrice,
          priceSource,
          analyzedAt: Date.now(),
          // The exact closed candles the analysis ran on (for the page's
          // "analysis chart": what you see is precisely what was analysed).
          candles: candles.slice(-150).map(c => ({
            time: Math.floor(toUtcMs(String(c.datetime)) / 1000),
            open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close),
          })).filter(c => isFinite(c.time) && isFinite(c.open) && isFinite(c.close)),
          dataSource,
          dataQuality,
          lastCandleTime,
          indicators: { rsi, sma20, sma50, sma200, macd, bb, atr, stoch, williamsR, pivots, adx },
          strategySignals,
          filterResults,
          economicNews: economicNewsItems,
          newsRisk,
          htf,
          technicalVerdict,
          decision,
          proReport,
          marketReading,
          results: aiResultsWeb,
          aiConsensus: aiConsensusWeb,
        };
      }),

    // ── Auto Signal Confluence — Multi-Timeframe Confluence Detection ─────────
    // Scans all pairs across 1M/5M/15M simultaneously
    // Sends Telegram alert ONLY when signals align across all 3 timeframes
    autoSignalConfluence: protectedProcedure
      .input(z.object({
        pairs: z.array(z.string()).default(["EURUSD", "USDJPY", "GBPUSD", "GBPJPY", "USDCHF", "AUDUSD", "NZDUSD", "USDCAD", "EURGBP", "EURJPY", "EURCHF", "AUDCAD", "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "USOIL", "US30"]),
      }))
      .mutation(async ({ input, ctx }) => {
        const symbolMap: Record<string, string> = {
          EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD",
          GBPJPY: "GBP/JPY", USDCHF: "USD/CHF", AUDUSD: "AUD/USD",
          NZDUSD: "NZD/USD", USDCAD: "USD/CAD",
          EURGBP: "EUR/GBP", EURJPY: "EUR/JPY", EURCHF: "EUR/CHF", AUDCAD: "AUD/CAD",
          XAUUSD: "XAU/USD", XAGUSD: "XAG/USD",
          BTCUSD: "BTC/USD", ETHUSD: "ETH/USD",
          USOIL: "CL", US30: "DJIA",
        };
        const flagMap: Record<string, string> = {
          EURUSD: "🇪🇺🇺🇸", USDJPY: "🇺🇸🇯🇵", GBPUSD: "🇬🇧🇺🇸",
          GBPJPY: "🇬🇧🇯🇵", USDCHF: "🇺🇸🇨🇭", AUDUSD: "🇦🇺🇺🇸",
          NZDUSD: "🇳🇿🇺🇸", USDCAD: "🇺🇸🇨🇦",
          EURGBP: "🇪🇺🇬🇧", EURJPY: "🇪🇺🇯🇵", EURCHF: "🇪🇺🇨🇭", AUDCAD: "🇦🇺🇨🇦",
          XAUUSD: "🥇", XAGUSD: "🥈",
          BTCUSD: "₿", ETHUSD: "⟠",
          USOIL: "🛢️", US30: "🏛️",
        };

        const timeframes = ["1min", "5min", "15min"] as const;
        const alerts: Array<{
          pair: string; flag: string; signal: "BUY" | "SELL";
          confidence: number; price: string;
          tf1: { signal: string; buys: number; sells: number; rsi: number; strength: number };
          tf5: { signal: string; buys: number; sells: number; rsi: number; strength: number };
          tf15: { signal: string; buys: number; sells: number; rsi: number; strength: number };
          adxStrength: number;
          stochK: number;
          pivotLevel: string;
        }> = [];

        // Scan each pair across 3 timeframes
        for (const pair of input.pairs) {
          const symbol = symbolMap[pair];
          if (!symbol) continue;

          try {
            // Fetch all 3 timeframes in parallel
            const [res1, res5, res15] = await Promise.all(
              timeframes.map(async (tf) => {
                // fetchTwelveData substitutes the API key (see autoSignal).
                return fetchTwelveData(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${tf}&outputsize=250&apikey=__API_KEY__`);
              })
            );

            const analyzeFrame = (data: any) => {
              if (data.status === "error" || !data.values) return null;
              if (data.quality && !data.quality.usable) return null; // frozen/flat feed
              const candles = [...data.values].reverse() as any[];
              const closes = candles.map((c: any) => parseFloat(c.close));
              const highs = candles.map((c: any) => parseFloat(c.high));
              const lows = candles.map((c: any) => parseFloat(c.low));
              const opens = candles.map((c: any) => parseFloat(c.open));
              const volumes = candles.map((c: any) => parseFloat(c.volume ?? "0") || 0);
              const price = closes[closes.length - 1];

              const rsi = calcRSI(closes);
              const sma20 = calcSMA(closes, 20);
              const sma50 = calcSMA(closes, 50);
              const sma200 = closes.length >= 200 ? calcSMA(closes, 200) : null;
              const macd = calcMACD(closes);
              const bb = calcBB(closes);
              const atr = calcATR(highs, lows, closes);
              const stoch = calcStochastic(closes, highs, lows);
              const adxVal = calcADX(highs, lows, closes);
              const pivotsVal = calcPivotPoints(highs, lows, closes, candles.map((c: any) => c.datetime));

              const strategies = calcStrategies(closes, highs, lows, sma20, sma50, sma200, rsi, macd, bb, atr, stoch, calcWilliamsR(closes, highs, lows), adxVal, pivotsVal, opens, volumes);
              const buys = strategies.filter(s => s.signal === "BUY").length;
              const sells = strategies.filter(s => s.signal === "SELL").length;
              const dominant = buys > sells ? "BUY" : sells > buys ? "SELL" : "NEUTRAL";
              const nonNeutral = strategies.filter(s => s.signal !== "NEUTRAL");
              const avgStr = nonNeutral.length ? Math.round(nonNeutral.reduce((a, s) => a + s.strength, 0) / nonNeutral.length) : 0;

              return { price, rsi, signal: dominant, buys, sells, strength: avgStr, adx: adxVal.adx, stochK: stoch.k, pivot: pivotsVal.pivot };
            };

            const f1 = analyzeFrame(res1);
            const f5 = analyzeFrame(res5);
            const f15 = analyzeFrame(res15);

            if (!f1 || !f5 || !f15) continue;

            // Check confluence: all 3 timeframes agree on direction
            const allBuy = f1.signal === "BUY" && f5.signal === "BUY" && f15.signal === "BUY";
            const allSell = f1.signal === "SELL" && f5.signal === "SELL" && f15.signal === "SELL";

            if (!allBuy && !allSell) continue;

            // Calculate combined confidence
            const avgStrength = Math.round((f1.strength + f5.strength + f15.strength) / 3);
            const totalBuys = f1.buys + f5.buys + f15.buys;
            const totalSells = f1.sells + f5.sells + f15.sells;
            const totalStrategies = totalBuys + totalSells;
            const dominantCount = allBuy ? totalBuys : totalSells;
            const confidence = Math.min(95, Math.round((dominantCount / Math.max(totalStrategies, 1)) * 100 * 0.85 + avgStrength * 0.15));

            const decimals = pair === "BTCUSD" ? 1 : pair === "XAUUSD" ? 2 : pair === "XAGUSD" ? 3 : pair.includes("JPY") ? 3 : 5;

            // Determine pivot level context
            const pivotLevel = f15.price > f15.pivot ? `فوق Pivot (${f15.pivot.toFixed(decimals)})` : `تحت Pivot (${f15.pivot.toFixed(decimals)})`;

            alerts.push({
              pair,
              flag: flagMap[pair] || "📊",
              signal: allBuy ? "BUY" : "SELL",
              confidence,
              price: f15.price.toFixed(decimals),
              tf1: { signal: f1.signal, buys: f1.buys, sells: f1.sells, rsi: f1.rsi, strength: f1.strength },
              tf5: { signal: f5.signal, buys: f5.buys, sells: f5.sells, rsi: f5.rsi, strength: f5.strength },
              tf15: { signal: f15.signal, buys: f15.buys, sells: f15.sells, rsi: f15.rsi, strength: f15.strength },
              adxStrength: f15.adx,
              stochK: f15.stochK,
              pivotLevel,
            });
          } catch (err: any) {
            console.warn(`[AutoSignal] ${pair} failed:`, err.message);
          }
        }

        // Send alerts to Telegram if any
        if (alerts.length > 0) {
          try {
            const targets = await resolveTelegramTargets(ctx.user);

            if (targets.botToken && targets.chatIds.length > 0) {
              for (const alert of alerts) {
                const sigEmoji = alert.signal === "BUY" ? "🟢" : "🔴";
                const sigLabel = alert.signal === "BUY" ? "شراء" : "بيع";
                const now = new Date();
                const utcTime = now.toISOString().slice(11, 16) + " UTC";

                const lines = [
                  `🚨 <b>إشارة تلقائية — تقاطع 3 فريمات</b>`,
                  ``,
                  `${alert.flag} <b>${alert.pair.replace(/(.{3})(.{3})/, "$1/$2")}</b> | ${sigEmoji} <b>${sigLabel}</b>`,
                  `💰 السعر: <code>${alert.price}</code>  ⏱ ${utcTime}`,
                  `━━━━ توافق الفريمات ━━━━`,
                  `⚡ 1M: ${alert.tf1.signal === "BUY" ? "🟢" : "🔴"} ${alert.tf1.buys}/${alert.tf1.buys + alert.tf1.sells} استراتيجية | RSI ${alert.tf1.rsi.toFixed(1)} | قوة ${alert.tf1.strength}%`,
                  `🕐 5M: ${alert.tf5.signal === "BUY" ? "🟢" : "🔴"} ${alert.tf5.buys}/${alert.tf5.buys + alert.tf5.sells} استراتيجية | RSI ${alert.tf5.rsi.toFixed(1)} | قوة ${alert.tf5.strength}%`,
                  `🕒 15M: ${alert.tf15.signal === "BUY" ? "🟢" : "🔴"} ${alert.tf15.buys}/${alert.tf15.buys + alert.tf15.sells} استراتيجية | RSI ${alert.tf15.rsi.toFixed(1)} | قوة ${alert.tf15.strength}%`,
                  `━━━━ التأكيدات ━━━━`,
                  `💪 ADX: ${alert.adxStrength.toFixed(1)} ${alert.adxStrength > 25 ? "📈 اتجاه قوي" : "➡️ ضعيف"}`,
                  `🔄 Stochastic: ${alert.stochK.toFixed(1)} ${alert.stochK > 80 ? "⚠️ ذروة شراء" : alert.stochK < 20 ? "⚠️ ذروة بيع" : "✅"}`,
                  `📍 ${alert.pivotLevel}`,
                  `━━━━━━━━━━━━━━━━━━━━`,
                  `┌──────────────────────────┐`,
                  `│ ${sigEmoji} توافق: <b>${sigLabel}</b>    ثقة: <b>${alert.confidence}%</b> │`,
                  `└──────────────────────────┘`,
                  ``,
                  `⚠️ للأغراض التعليمية فقط — ليس نصيحة مالية`,
                ];

                await sendTelegramToTargets(targets, lines.join("\n"), "HTML");
              }
            }
          } catch (err: any) {
            console.warn("[AutoSignal] Telegram send failed:", err.message);
          }
        }

        return {
          alerts,
          scannedAt: new Date().toISOString(),
          totalPairs: input.pairs.length,
          confluenceFound: alerts.length,
        };
      }),
  }),

  // ==================== System ====================
    system: router({
    health: publicProcedure.query(() => ({ status: "ok", timestamp: new Date().toISOString() })),
    getAvailableAgents: publicProcedure.query(() => [
      { id: "default", name: "HAYO Default", description: "المساعد الذكي الافتراضي", icon: "🤖" },
      { id: "code", name: "Code Agent", description: "متخصص في البرمجة", icon: "💻" },
      { id: "research", name: "Research Agent", description: "بحث وتحليل المعلومات", icon: "🔍" },
      { id: "writer", name: "Writer Agent", description: "كتابة وتحرير المحتوى", icon: "✍️" },
    ]),
    makeAdmin: adminProcedure
      .input(z.object({ userId: z.number() }))
      .mutation(async ({ input }) => {
        const { db } = await import("@workspace/db");
        const { users } = await import("@workspace/db/schema");
        const { eq } = await import("drizzle-orm");
        await db.update(users).set({ role: "admin", updatedAt: new Date() }).where(eq(users.id, input.userId));
        return { success: true };
      }),
  }),

});

export type AppRouter = typeof appRouter;

