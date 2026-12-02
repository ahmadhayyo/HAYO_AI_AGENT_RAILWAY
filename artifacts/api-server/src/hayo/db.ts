import { db } from "@workspace/db";
import {
  users, conversations, messages, uploadedFiles,
  subscriptionPlans, subscriptions, usageRecords, apiKeys, integrations, subscriptionCodes,
  type User, type InsertUser, type Conversation, type InsertConversation,
  type MessageRow, type InsertMessage, type UploadedFile, type InsertUploadedFile,
  type SubscriptionPlan, type InsertSubscriptionPlan, type Subscription, type InsertSubscription,
  type ApiKey, type InsertApiKey, type UsageRecord, type Integration,
} from "@workspace/db/schema";
import { eq, desc, and, sql, gte, lte, count, isNotNull, gt } from "drizzle-orm";
import { createHash, randomBytes } from "crypto";
import { hashPassword, verifyPassword, isLegacyHash, OWNER_EMAIL, isOwnerEmail } from "./auth";

export type { User, Conversation, MessageRow, UploadedFile, SubscriptionPlan, Subscription, ApiKey, UsageRecord, Integration };

// Guard function to ensure database is available
function ensureDb() {
  if (!db) {
    throw new Error("[Database] Database is not available. Make sure DATABASE_URL is set.");
  }
  return db;
}

// ==================== Users ====================
export async function upsertUser(user: InsertUser): Promise<void> {
  const database = ensureDb();
  const now = new Date();
  await database.insert(users).values({ ...user, updatedAt: now, lastSignedIn: now })
    .onConflictDoUpdate({
      target: users.openId,
      set: {
        name: user.name,
        email: user.email,
        lastSignedIn: now,
        updatedAt: now,
        ...(user.role ? { role: user.role } : {}),
      },
    });
}

// OWNER_EMAIL is defined in ./auth (env-overridable, single source of truth).

export async function createUser(data: { name: string; email: string; password: string }): Promise<User> {
  const normalizedEmail = data.email.toLowerCase().trim();
  const existing = await db.select().from(users).where(sql`lower(${users.email}) = ${normalizedEmail}`).limit(1);
  if (existing[0]) throw new Error("البريد الإلكتروني مسجل مسبقاً");

  const openId = `local_${randomBytes(16).toString("hex")}`;
  const passwordHash = hashPassword(data.password);
  const isOwner = normalizedEmail === OWNER_EMAIL.toLowerCase();
  const isFirstUser = (await db.select({ c: count() }).from(users))[0]?.c === 0;

  const result = await db.insert(users).values({
    openId,
    name: data.name,
    email: normalizedEmail,
    passwordHash,
    loginMethod: "password",
    role: (isOwner || isFirstUser) ? "admin" : "user",
    lastSignedIn: new Date(),
  }).returning();

  // Ensure owner always has admin role (in case DB was reset)
  if (isOwner && result[0]?.role !== "admin") {
    await db.update(users).set({ role: "admin" }).where(eq(users.id, result[0].id));
    result[0].role = "admin";
  }

  return result[0];
}

export async function loginUser(email: string, password: string): Promise<User> {
  const normalizedEmail = email.toLowerCase().trim();
  // Fetch ALL rows for this email. There can legitimately be duplicates (e.g. an
  // account created via password + one seeded/created by another path); without
  // an explicit choice, `LIMIT 1` returns an arbitrary row, which is why the
  // owner sometimes logged into the admin account and sometimes a "free" one.
  const rows = await db.select().from(users).where(sql`lower(${users.email}) = ${normalizedEmail}`);
  if (rows.length === 0) throw new Error("البريد الإلكتروني أو كلمة المرور غير صحيحة");

  // Authenticate against whichever duplicate actually holds the correct password.
  const matched = rows.find((u: User) => u.passwordHash && verifyPassword(password, u.passwordHash));
  if (!matched) throw new Error("البريد الإلكتروني أو كلمة المرور غير صحيحة");

  // Resolve the account to log into. For the OWNER email we always collapse onto
  // ONE canonical owner account (an existing admin row, else the oldest) and
  // guarantee it is admin — so the owner can never land on a duplicate free
  // account regardless of which row their password matched.
  let account = matched;
  if (isOwnerEmail(normalizedEmail)) {
    account = rows.find((u: User) => u.role === "admin") ?? [...rows].sort((a: User, b: User) => a.id - b.id)[0];
    if (account.role !== "admin") {
      await db.update(users).set({ role: "admin", updatedAt: new Date() }).where(eq(users.id, account.id));
      account.role = "admin";
    }
  }

  // Transparently upgrade the legacy sha256 hash on the row that verified.
  if (isLegacyHash(matched.passwordHash)) {
    await db.update(users).set({ passwordHash: hashPassword(password), updatedAt: new Date() }).where(eq(users.id, matched.id));
  }
  await db.update(users).set({ lastSignedIn: new Date(), updatedAt: new Date() }).where(eq(users.id, account.id));
  return account;
}

export async function getUserById(id: number): Promise<User | undefined> {
  const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return result[0];
}

export async function getAllUsers(): Promise<User[]> {
  return db.select().from(users).orderBy(desc(users.createdAt));
}

// ==================== Conversations ====================
export async function createConversation(data: InsertConversation): Promise<number> {
  const result = await db.insert(conversations).values(data).returning({ id: conversations.id });
  return result[0].id;
}

export async function getUserConversations(userId: number): Promise<Conversation[]> {
  return db.select().from(conversations).where(eq(conversations.userId, userId)).orderBy(desc(conversations.updatedAt));
}

export async function getConversation(id: number, userId: number): Promise<Conversation | undefined> {
  const result = await db.select().from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId))).limit(1);
  return result[0];
}

export async function updateConversationTitle(id: number, userId: number, title: string): Promise<void> {
  // Scope by userId so a user can only rename their OWN conversations (prevents IDOR).
  await db.update(conversations).set({ title, updatedAt: new Date() })
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)));
}

export async function deleteConversation(id: number, userId: number): Promise<void> {
  // Verify ownership before deleting anything (prevents IDOR deletion of others' data).
  const owned = await db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId))).limit(1);
  if (!owned[0]) return;
  await db.delete(messages).where(eq(messages.conversationId, id));
  await db.delete(conversations).where(and(eq(conversations.id, id), eq(conversations.userId, userId)));
}

// ==================== Messages ====================
export async function addMessage(data: InsertMessage): Promise<number> {
  const result = await db.insert(messages).values(data).returning({ id: messages.id });
  await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, data.conversationId));
  return result[0].id;
}

export async function getConversationMessages(conversationId: number): Promise<MessageRow[]> {
  return db.select().from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(messages.createdAt);
}

// ==================== Files ====================
export async function saveUploadedFile(data: InsertUploadedFile): Promise<number> {
  const result = await db.insert(uploadedFiles).values(data).returning({ id: uploadedFiles.id });
  return result[0].id;
}

export async function getUserFiles(userId: number): Promise<UploadedFile[]> {
  return db.select().from(uploadedFiles)
    .where(eq(uploadedFiles.userId, userId))
    .orderBy(desc(uploadedFiles.createdAt));
}

export async function getFileById(id: number): Promise<UploadedFile | undefined> {
  const result = await db.select().from(uploadedFiles).where(eq(uploadedFiles.id, id)).limit(1);
  return result[0];
}

export async function deleteFile(id: number, userId: number): Promise<void> {
  await db.delete(uploadedFiles)
    .where(and(eq(uploadedFiles.id, id), eq(uploadedFiles.userId, userId)));
}

// ==================== Plans ====================
export async function getActivePlans(): Promise<SubscriptionPlan[]> {
  let plans = await db.select().from(subscriptionPlans)
    .where(eq(subscriptionPlans.isActive, true))
    .orderBy(subscriptionPlans.sortOrder);

  // Self-heal: if there are NO active plans the admin code-generation dropdown
  // (and pricing page) would be empty. This happens if the boot seed failed or
  // every plan got deactivated. Reactivate any existing plans and seed the
  // defaults, then re-read. Only triggers in the already-broken empty state.
  if (plans.length === 0) {
    try {
      await db.update(subscriptionPlans).set({ isActive: true });
      await seedDefaultPlans();
    } catch (e: any) {
      console.warn("[Plans] self-heal failed:", e?.message);
    }
    plans = await db.select().from(subscriptionPlans)
      .where(eq(subscriptionPlans.isActive, true))
      .orderBy(subscriptionPlans.sortOrder);
  }
  return plans;
}

export async function getPlanById(id: number): Promise<SubscriptionPlan | undefined> {
  const result = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, id)).limit(1);
  return result[0];
}

/**
 * Idempotently ensure the subscription tables have every column the current
 * schema expects. Root cause of the broken plan dropdown + code generation: the
 * production DB drifted out of sync (Railway's boot `drizzle-kit push` step was
 * failing silently — its error is swallowed by `|| echo "warning"`), so
 * plans.list / getEffectivePlan threw "column ... does not exist" 500s.
 * `ADD COLUMN IF NOT EXISTS` is a no-op when the column already exists, so this
 * is safe to run on every boot and needs no drizzle-kit.
 */
export async function ensureSubscriptionSchema(): Promise<void> {
  if (!db) return;
  const ddl: string[] = [
    // ── subscriptionPlans ──
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "displayName" varchar(128) NOT NULL DEFAULT ''`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "description" text`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "priceMonthly" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "priceYearly" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "dailyMessageLimit" integer NOT NULL DEFAULT 10`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "monthlyMessageLimit" integer NOT NULL DEFAULT 100`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "monthlyCredits" integer NOT NULL DEFAULT 50`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "dailyCreditLimit" integer NOT NULL DEFAULT 10`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "allowedModels" varchar(128) NOT NULL DEFAULT 'haiku'`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "maxAgentPipelines" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "maxWarRoomBattles" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "maxFileUploadMB" integer NOT NULL DEFAULT 5`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "maxCodeExecutionSec" integer NOT NULL DEFAULT 30`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseWebSearch" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseImageGen" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseFileCreation" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseSandbox" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseReverse" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseAppBuilder" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseCodeAgent" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseTrading" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "canUseOsint" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "prioritySupport" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "isActive" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "sortOrder" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "createdAt" timestamp NOT NULL DEFAULT now()`,
    `ALTER TABLE "subscriptionPlans" ADD COLUMN IF NOT EXISTS "updatedAt" timestamp NOT NULL DEFAULT now()`,
    // ── subscriptionCodes (FK/NOT-NULL columns added nullable to avoid failing on existing rows) ──
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "durationDays" integer NOT NULL DEFAULT 30`,
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "createdBy" integer`,
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "usedBy" integer`,
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "usedAt" timestamp`,
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "expiresAt" timestamp`,
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "note" text`,
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "isActive" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "subscriptionCodes" ADD COLUMN IF NOT EXISTS "createdAt" timestamp NOT NULL DEFAULT now()`,
    // ── subscriptions ──
    `ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "amountPaid" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "paymentInfo" text`,
    `ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "startDate" timestamp`,
    `ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "endDate" timestamp`,
    `ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "createdAt" timestamp NOT NULL DEFAULT now()`,
    `ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "updatedAt" timestamp NOT NULL DEFAULT now()`,
    // ── broker accounts / trades (drizzle-kit push fails at boot in production,
    //    so these were never created and broker.listAccounts returned 500) ──
    `DO $$ BEGIN CREATE TYPE "broker_platform" AS ENUM ('quotex','iqoption','pocketoption','olymptrade','oanda','mt4','mt5'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    `DO $$ BEGIN CREATE TYPE "trade_result" AS ENUM ('pending','win','loss','draw','cancelled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    `CREATE TABLE IF NOT EXISTS "broker_accounts" (
      "id" serial PRIMARY KEY,
      "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "platform" "broker_platform" NOT NULL,
      "account_email" text, "account_name" text,
      "account_password_enc" text, "api_token_enc" text, "api_secret_enc" text,
      "external_account_id" text, "server_host" text,
      "environment" text DEFAULT 'practice',
      "connection_status" text DEFAULT 'disconnected', "connection_message" text,
      "last_connected_at" timestamp,
      "auto_trade_enabled" boolean NOT NULL DEFAULT false,
      "risk_percent" numeric(5,2) DEFAULT 1.00,
      "is_active" boolean NOT NULL DEFAULT true,
      "balance" numeric(15,2), "currency" text DEFAULT 'USD',
      "created_at" timestamp NOT NULL DEFAULT now(),
      "updated_at" timestamp NOT NULL DEFAULT now()
    )`,
    // An older broker_accounts (created before this schema) is not changed by
    // CREATE TABLE IF NOT EXISTS — add any column it lacks.
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "account_email" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "account_name" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "account_password_enc" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "api_token_enc" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "api_secret_enc" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "external_account_id" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "server_host" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "environment" text DEFAULT 'practice'`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "connection_status" text DEFAULT 'disconnected'`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "connection_message" text`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "last_connected_at" timestamp`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "auto_trade_enabled" boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "risk_percent" numeric(5,2) DEFAULT 1.00`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT true`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "balance" numeric(15,2)`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "currency" text DEFAULT 'USD'`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "created_at" timestamp NOT NULL DEFAULT now()`,
    `ALTER TABLE "broker_accounts" ADD COLUMN IF NOT EXISTS "updated_at" timestamp NOT NULL DEFAULT now()`,
    `CREATE INDEX IF NOT EXISTS "broker_accounts_user_id_idx" ON "broker_accounts" ("user_id")`,
    `CREATE TABLE IF NOT EXISTS "broker_trades" (
      "id" serial PRIMARY KEY,
      "broker_account_id" integer NOT NULL REFERENCES "broker_accounts"("id") ON DELETE CASCADE,
      "asset" text NOT NULL, "direction" text NOT NULL,
      "amount" numeric(15,2) NOT NULL, "duration_seconds" integer NOT NULL,
      "entry_price" numeric(20,8), "exit_price" numeric(20,8),
      "result" "trade_result" NOT NULL DEFAULT 'pending',
      "profit_loss" numeric(15,2),
      "opened_at" timestamp NOT NULL DEFAULT now(), "closed_at" timestamp,
      "external_trade_id" text, "signal_source" text,
      "created_at" timestamp NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "broker_trades_account_id_idx" ON "broker_trades" ("broker_account_id")`,
    `CREATE INDEX IF NOT EXISTS "broker_trades_opened_at_idx" ON "broker_trades" ("opened_at")`,
  ];
  let ok = 0;
  for (const stmt of ddl) {
    try { await db.execute(sql.raw(stmt)); ok++; }
    catch (e: any) { console.warn("[Schema] ensure failed:", stmt.slice(0, 70), "—", e?.message); }
  }
  console.log(`[Schema] ensureSubscriptionSchema: ${ok}/${ddl.length} statements applied`);
}

// ==================== Signal Performance Journal ====================
// Standalone table (not in the Drizzle schema package) — created idempotently
// at boot. Tracks each logged forex signal and its realized outcome so the
// owner can measure win-rate / profit-factor / avg R per pair.
// ─── Bot settings (key → JSON) ─────────────────────────────────────────
// Persists the Telegram bot's auto-signal / convergence settings so they
// survive restarts and redeploys (they were in-memory only).
let botSettingsReady = false;
async function ensureBotSettingsSchema(): Promise<boolean> {
  if (!db) return false;
  if (botSettingsReady) return true;
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "botSettings" (
      "key" varchar(64) PRIMARY KEY,
      "value" jsonb NOT NULL,
      "updatedAt" timestamp NOT NULL DEFAULT now()
    )`));
  botSettingsReady = true;
  return true;
}

export async function loadBotSetting<T = unknown>(key: string): Promise<T | null> {
  try {
    if (!(await ensureBotSettingsSchema())) return null;
    const res: any = await db!.execute(sql`SELECT "value" FROM "botSettings" WHERE "key" = ${key} LIMIT 1`);
    const row = (res.rows ?? res ?? [])[0];
    return row ? (row.value as T) : null;
  } catch (err: any) {
    console.error(`[Settings] load ${key} failed:`, err.message);
    return null;
  }
}

export async function saveBotSetting(key: string, value: unknown): Promise<void> {
  try {
    if (!(await ensureBotSettingsSchema())) return;
    const json = JSON.stringify(value);
    await db!.execute(sql`
      INSERT INTO "botSettings" ("key", "value", "updatedAt") VALUES (${key}, ${json}::jsonb, now())
      ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = now()`);
  } catch (err: any) {
    console.error(`[Settings] save ${key} failed:`, err.message);
  }
}

let signalJournalReady = false;
export async function ensureSignalJournalSchema(): Promise<void> {
  if (!db || signalJournalReady) return;
  try {
    await db.execute(sql.raw(`
      CREATE TABLE IF NOT EXISTS "signalJournal" (
        "id" serial PRIMARY KEY,
        "userId" integer,
        "pair" varchar(16) NOT NULL,
        "timeframe" varchar(8) NOT NULL,
        "direction" varchar(4) NOT NULL,
        "entry" double precision NOT NULL,
        "stopLoss" double precision NOT NULL,
        "takeProfit" double precision,
        "confidence" integer NOT NULL DEFAULT 0,
        "source" varchar(16) NOT NULL DEFAULT 'manual',
        "status" varchar(12) NOT NULL DEFAULT 'open',
        "outcomeR" double precision,
        "closePrice" double precision,
        "note" text,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "closedAt" timestamp
      )`));
    // Repair: tg-box / tg-tmasr were graded with forex SL/TP rules (SL = entry),
    // so each closed as an instant loss at the entry price. Those grades are
    // meaningless — mark them expired so they leave the win-rate statistics.
    // (A true binary tie also closes at the entry price; a tie is a refund.)
    await db.execute(sql.raw(`
      UPDATE "signalJournal" SET "status" = 'expired', "outcomeR" = NULL
      WHERE "source" IN ('tg-box', 'tg-tmasr') AND "status" = 'loss' AND "closePrice" = "entry"`));
    signalJournalReady = true;
    console.log("[Schema] ensureSignalJournalSchema: ok");
  } catch (e: any) {
    console.warn("[Schema] ensureSignalJournalSchema failed:", e?.message);
  }
}

export interface SignalJournalInput {
  userId?: number | null;
  pair: string; timeframe: string; direction: "BUY" | "SELL";
  entry: number; stopLoss: number; takeProfit?: number | null;
  confidence?: number; source?: string; note?: string | null;
}
export async function insertSignalJournal(s: SignalJournalInput): Promise<number> {
  const database = ensureDb();
  const res: any = await database.execute(sql`
    INSERT INTO "signalJournal" ("userId","pair","timeframe","direction","entry","stopLoss","takeProfit","confidence","source","note")
    VALUES (${s.userId ?? null}, ${s.pair}, ${s.timeframe}, ${s.direction}, ${s.entry}, ${s.stopLoss}, ${s.takeProfit ?? null}, ${s.confidence ?? 0}, ${s.source ?? "manual"}, ${s.note ?? null})
    RETURNING "id"`);
  const rows = res.rows ?? res;
  return rows?.[0]?.id ?? 0;
}

export async function getOpenSignals(): Promise<any[]> {
  if (!db) return [];
  const res: any = await db.execute(sql`SELECT * FROM "signalJournal" WHERE "status" = 'open' ORDER BY "createdAt" ASC LIMIT 500`);
  return res.rows ?? res ?? [];
}

export async function closeSignalJournal(id: number, status: "win" | "loss" | "expired", closePrice: number | null, outcomeR: number | null): Promise<void> {
  if (!db) return;
  await db.execute(sql`UPDATE "signalJournal" SET "status" = ${status}, "closePrice" = ${closePrice}, "outcomeR" = ${outcomeR}, "closedAt" = now() WHERE "id" = ${id}`);
}

/** Close a martingale-graded signal and record which step settled it (mg:G0|G1|G2|L|T|T1|T2). */
export async function closeSignalJournalMg(id: number, status: "win" | "loss" | "expired", closePrice: number | null, outcomeR: number | null, step: string): Promise<void> {
  if (!db) return;
  await db.execute(sql`UPDATE "signalJournal" SET "status" = ${status}, "closePrice" = ${closePrice}, "outcomeR" = ${outcomeR},
    "note" = COALESCE("note", '') || ${";mg:" + step}, "closedAt" = now() WHERE "id" = ${id}`);
}

/** Graded HAYO ULTIMATE FUSION trades, oldest first (for the every-20-trades report). */
export async function getFusionClosedTrades(): Promise<Array<{ note: string | null; outcomeR: number | null }>> {
  if (!db) return [];
  const res: any = await db.execute(sql`SELECT "note", "outcomeR" FROM "signalJournal"
    WHERE "source" = 'tg-fusion' AND "status" <> 'open' AND "note" LIKE '%;mg:%' ORDER BY "closedAt" ASC, "id" ASC`);
  return res.rows ?? res ?? [];
}

export async function getJournalList(limit = 50, userId?: number | null): Promise<any[]> {
  if (!db) return [];
  const res: any = userId != null
    ? await db.execute(sql`SELECT * FROM "signalJournal" WHERE "userId" = ${userId} ORDER BY "createdAt" DESC LIMIT ${limit}`)
    : await db.execute(sql`SELECT * FROM "signalJournal" ORDER BY "createdAt" DESC LIMIT ${limit}`);
  return res.rows ?? res ?? [];
}

/**
 * kind: "forex" (default — everything except binary-options rows),
 * "binary" (auto binary signals, 'tg-bin'), "weights" (weighted convergence,
 * 'tg-wgt') or "all".
 */
export async function getJournalStats(userId?: number | null, kind: "forex" | "binary" | "weights" | "trap" | "pro" | "all" = "forex"): Promise<any> {
  if (!db) return null;
  const kindSql = kind === "binary" ? sql`"source" IN ('tg-pro-bin', 'tg-bin', 'tg-wgt', 'tg-box', 'tg-trap', 'tg-tmasr', 'tg-fusion', 'tg-tech', 'tg-conv-bin', 'tg-conv-shadow')`
    : kind === "weights" ? sql`"source" = 'tg-wgt'`
    : kind === "trap" ? sql`"source" = 'tg-trap'`
    : kind === "pro" ? sql`"source" LIKE 'tg-pro%' AND "source" <> 'tg-pro-bin'`
    : kind === "forex" ? sql`"source" NOT IN ('tg-pro-bin', 'tg-bin', 'tg-wgt', 'tg-box', 'tg-trap', 'tg-tmasr', 'tg-fusion', 'tg-tech', 'tg-conv-bin', 'tg-conv-shadow')`
    : sql`TRUE`;
  const whereClause = userId != null ? sql`WHERE "userId" = ${userId} AND ${kindSql}` : sql`WHERE ${kindSql}`;
  const res: any = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE "status" = 'win')  AS wins,
      count(*) FILTER (WHERE "status" = 'loss') AS losses,
      count(*) FILTER (WHERE "status" = 'open') AS open,
      count(*) FILTER (WHERE "status" = 'expired') AS expired,
      count(*) AS total,
      COALESCE(sum("outcomeR") FILTER (WHERE "status" = 'win'), 0)  AS gross_win_r,
      COALESCE(sum("outcomeR") FILTER (WHERE "status" = 'loss'), 0) AS gross_loss_r,
      COALESCE(avg("outcomeR") FILTER (WHERE "status" IN ('win','loss')), 0) AS avg_r
    FROM "signalJournal" ${whereClause}`);
  const r = (res.rows ?? res ?? [])[0] || {};
  const wins = Number(r.wins || 0), losses = Number(r.losses || 0);
  const grossWin = Number(r.gross_win_r || 0), grossLoss = Math.abs(Number(r.gross_loss_r || 0));
  const closed = wins + losses;
  // Per-pair breakdown
  const pairRes: any = await db.execute(sql`
    SELECT "pair",
      count(*) FILTER (WHERE "status" = 'win')  AS wins,
      count(*) FILTER (WHERE "status" = 'loss') AS losses
    FROM "signalJournal" ${whereClause} GROUP BY "pair" ORDER BY count(*) DESC LIMIT 12`);
  const byPair = (pairRes.rows ?? pairRes ?? []).map((p: any) => {
    const w = Number(p.wins || 0), l = Number(p.losses || 0);
    return { pair: p.pair, wins: w, losses: l, winRate: w + l > 0 ? Math.round((w / (w + l)) * 100) : 0 };
  });
  return {
    wins, losses, open: Number(r.open || 0), expired: Number(r.expired || 0), total: Number(r.total || 0),
    winRate: closed > 0 ? Math.round((wins / closed) * 100) : 0,
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : (grossWin > 0 ? 999 : 0),
    avgR: Number(Number(r.avg_r || 0).toFixed(2)),
    totalR: Number((grossWin - grossLoss).toFixed(2)),
    byPair,
  };
}

/** Latest closed live outcomes for one versioned convergence profile. */
export async function getConvergenceGateStats(userId: number | null | undefined, profile: string): Promise<{ wins: number; losses: number } | null> {
  if (!db) return null;
  const ownerClause = userId != null ? sql`AND "userId" = ${userId}` : sql``;
  const marker = `%convergence:${profile}`;
  const res: any = await db.execute(sql`
    SELECT count(*) FILTER (WHERE "status" = 'win') AS wins,
           count(*) FILTER (WHERE "status" = 'loss') AS losses
    FROM (
      SELECT "status" FROM "signalJournal"
      WHERE "source" IN ('tg-conv-bin', 'tg-conv-shadow') AND "note" LIKE ${marker}
        AND "status" IN ('win','loss') ${ownerClause}
      ORDER BY "closedAt" DESC LIMIT 30
    ) recent`);
  const row = (res.rows ?? res ?? [])[0] || {};
  return { wins: Number(row.wins ?? 0), losses: Number(row.losses ?? 0) };
}

export async function seedDefaultPlans(): Promise<void> {
  if (!db) {
    console.warn("[Seed] Database not available — skipping default plans seed");
    return;
  }

  try {
    const existing = await db.select({ c: count() }).from(subscriptionPlans);
  if ((existing[0]?.c ?? 0) > 0) {
    // Update existing plans with accurate pricing and limits (investment tiers).
    // Prices are in cents. Credit allotments / daily caps are tuned so the
    // effective $/1000-credits declines with tier (volume discount) while
    // staying above the blended provider cost basis.
    await db.update(subscriptionPlans).set({
      displayName: "تجريبي",
      description: "تجربة مجانية — 3 أيام",
      priceMonthly: 0, priceYearly: 0,
      monthlyCredits: 60, dailyCreditLimit: 20,
      dailyMessageLimit: 20, monthlyMessageLimit: 60,
      allowedModels: "haiku",
      maxAgentPipelines: 1, maxWarRoomBattles: 1,
      maxFileUploadMB: 5,
      canUseSandbox: false, canUseWebSearch: false, canUseImageGen: false, canUseFileCreation: false,
      canUseReverse: false, canUseAppBuilder: false, canUseCodeAgent: false, canUseTrading: false, canUseOsint: false,
      prioritySupport: false,
    }).where(eq(subscriptionPlans.name, "free"));

    await db.update(subscriptionPlans).set({
      displayName: "المبتدئ",
      description: "للاستخدام الشخصي والطلاب",
      priceMonthly: 1200, priceYearly: 12000,
      monthlyCredits: 700, dailyCreditLimit: 50,
      dailyMessageLimit: 50, monthlyMessageLimit: 700,
      allowedModels: "haiku,sonnet",
      maxAgentPipelines: 5, maxWarRoomBattles: 5,
      maxFileUploadMB: 20,
      canUseSandbox: false, canUseWebSearch: true, canUseImageGen: false, canUseFileCreation: true,
      canUseReverse: false, canUseAppBuilder: false, canUseCodeAgent: false, canUseTrading: false, canUseOsint: false,
      prioritySupport: false,
    }).where(eq(subscriptionPlans.name, "starter"));

    await db.update(subscriptionPlans).set({
      displayName: "الاحترافي",
      description: "للمحترفين والمستقلين",
      priceMonthly: 3900, priceYearly: 39000,
      monthlyCredits: 2500, dailyCreditLimit: 150,
      dailyMessageLimit: 150, monthlyMessageLimit: 2500,
      allowedModels: "haiku,sonnet,opus",
      maxAgentPipelines: 40, maxWarRoomBattles: 40,
      maxFileUploadMB: 75,
      canUseSandbox: true, canUseWebSearch: true, canUseImageGen: true, canUseFileCreation: true,
      canUseReverse: true, canUseAppBuilder: true, canUseCodeAgent: true, canUseTrading: false, canUseOsint: false,
      prioritySupport: false,
    }).where(eq(subscriptionPlans.name, "pro"));

    await db.update(subscriptionPlans).set({
      displayName: "الأعمال",
      description: "للشركات والفرق الكبيرة",
      priceMonthly: 9900, priceYearly: 99000,
      monthlyCredits: 7000, dailyCreditLimit: 400,
      dailyMessageLimit: 500, monthlyMessageLimit: 10000,
      allowedModels: "haiku,sonnet,opus",
      maxAgentPipelines: 200, maxWarRoomBattles: -1,
      maxFileUploadMB: 200,
      canUseSandbox: true, canUseWebSearch: true, canUseImageGen: true, canUseFileCreation: true,
      canUseReverse: true, canUseAppBuilder: true, canUseCodeAgent: true, canUseTrading: true, canUseOsint: true,
      prioritySupport: true,
    }).where(eq(subscriptionPlans.name, "business"));

    return;
  }

  await db.insert(subscriptionPlans).values([
    {
      name: "free",
      displayName: "تجريبي",
      description: "تجربة مجانية — 3 أيام",
      priceMonthly: 0, priceYearly: 0,
      monthlyCredits: 60, dailyCreditLimit: 20,
      dailyMessageLimit: 20, monthlyMessageLimit: 60,
      allowedModels: "haiku",
      maxAgentPipelines: 1, maxWarRoomBattles: 1,
      maxFileUploadMB: 5, canUseSandbox: false, canUseWebSearch: false, canUseImageGen: false, canUseFileCreation: false,
      canUseReverse: false, canUseAppBuilder: false, canUseCodeAgent: false, canUseTrading: false, canUseOsint: false,
      sortOrder: 0,
    },
    {
      name: "starter",
      displayName: "المبتدئ",
      description: "للاستخدام الشخصي والطلاب",
      priceMonthly: 1200, priceYearly: 12000,
      monthlyCredits: 700, dailyCreditLimit: 50,
      dailyMessageLimit: 50, monthlyMessageLimit: 700,
      allowedModels: "haiku,sonnet",
      maxAgentPipelines: 5, maxWarRoomBattles: 5,
      maxFileUploadMB: 20, canUseSandbox: false, canUseWebSearch: true, canUseImageGen: false, canUseFileCreation: true,
      canUseReverse: false, canUseAppBuilder: false, canUseCodeAgent: false, canUseTrading: false, canUseOsint: false,
      sortOrder: 1,
    },
    {
      name: "pro",
      displayName: "الاحترافي",
      description: "للمحترفين والمستقلين",
      priceMonthly: 3900, priceYearly: 39000,
      monthlyCredits: 2500, dailyCreditLimit: 150,
      dailyMessageLimit: 150, monthlyMessageLimit: 2500,
      allowedModels: "haiku,sonnet,opus",
      maxAgentPipelines: 40, maxWarRoomBattles: 40,
      maxFileUploadMB: 75, canUseSandbox: true, canUseWebSearch: true, canUseImageGen: true, canUseFileCreation: true,
      canUseReverse: true, canUseAppBuilder: true, canUseCodeAgent: true, canUseTrading: false, canUseOsint: false,
      sortOrder: 2,
    },
    {
      name: "business",
      displayName: "الأعمال",
      description: "للشركات والفرق الكبيرة",
      priceMonthly: 9900, priceYearly: 99000,
      monthlyCredits: 7000, dailyCreditLimit: 400,
      dailyMessageLimit: 500, monthlyMessageLimit: 10000,
      allowedModels: "haiku,sonnet,opus",
      maxAgentPipelines: 200, maxWarRoomBattles: -1,
      maxFileUploadMB: 200, canUseSandbox: true, canUseWebSearch: true, canUseImageGen: true, canUseFileCreation: true,
      canUseReverse: true, canUseAppBuilder: true, canUseCodeAgent: true, canUseTrading: true, canUseOsint: true,
      prioritySupport: true,
      sortOrder: 3,
    },
  ]);
  console.log("[DB] Default plans seeded");
  } catch (err: any) {
    console.warn("[Seed] Failed to seed plans (tables may not exist yet):", err.message);
  }
}

// ==================== Owner Account Seed ====================
const OWNER_PASSWORD_ENV = process.env.OWNER_PASSWORD;

export async function seedOwnerAccount(): Promise<void> {
  if (!db) {
    console.warn("[Seed] Database not available — skipping owner account seed");
    return;
  }

  try {
    const ownerEmailLower = OWNER_EMAIL.toLowerCase();
    const existing = await db.select().from(users).where(sql`lower(${users.email}) = ${ownerEmailLower}`).limit(1);
    if (existing.length > 0) {
      // Ensure owner always has admin role
      if (existing[0].role !== "admin") {
        await db.update(users).set({ role: "admin", updatedAt: new Date() }).where(eq(users.id, existing[0].id));
        console.log("[DB] Owner role restored to admin");
      }
      return;
    }
    // Create owner account on first startup.
    // The owner password must come from the OWNER_PASSWORD env var — it is NEVER
    // hard-coded (a hard-coded password committed to the repo is a full account
    // takeover). If it is not set we skip seeding; the owner can simply register
    // through the normal sign-up flow (OWNER_EMAIL is auto-granted admin role).
    if (!OWNER_PASSWORD_ENV || OWNER_PASSWORD_ENV.trim().length === 0) {
      console.warn(
        "[DB] OWNER_PASSWORD not set — skipping owner seed. " +
          "Register with the owner email to get the admin account, or set OWNER_PASSWORD.",
      );
      return;
    }
    const ownerPassword = OWNER_PASSWORD_ENV;
    const openId = `local_${randomBytes(16).toString("hex")}`;
    await db.insert(users).values({
      openId,
      name: "مالك المنصة",
      email: OWNER_EMAIL,
      passwordHash: hashPassword(ownerPassword),
      loginMethod: "password",
      role: "admin",
      lastSignedIn: new Date(),
    });
    console.log("[DB] Owner account seeded successfully");
  } catch (err: any) {
    console.warn("[DB] Owner seed warning:", err.message);
  }
}

// ==================== Subscriptions ====================
export async function getUserActiveSubscription(userId: number): Promise<Subscription | undefined> {
  const now = new Date();
  const result = await db.select().from(subscriptions)
    .where(and(
      eq(subscriptions.userId, userId),
      eq(subscriptions.status, "active"),
      gte(subscriptions.endDate, now),
    ))
    .orderBy(desc(subscriptions.startDate))
    .limit(1);
  return result[0];
}

export async function createSubscription(data: InsertSubscription): Promise<number> {
  const result = await db.insert(subscriptions).values(data).returning({ id: subscriptions.id });
  return result[0].id;
}

/**
 * SINGLE SOURCE OF TRUTH for a user's active plan.
 *
 * Historically the platform had two disconnected mechanisms:
 *   1. `subscriptions` table  — written by admin (manual activation after payment)
 *   2. `subscriptionCodes`    — written by code redemption + Stripe checkout
 * …but enforcement only ever read mechanism #2, so an admin-activated paying
 * subscriber silently fell back to the free plan. This helper reads BOTH (no
 * feature removed) and returns the effective plan, with the `subscriptions`
 * table taking precedence, then an active code, then the free plan.
 */
export async function getEffectivePlan(
  userId: number,
): Promise<{ plan: SubscriptionPlan; source: "subscription" | "code" | "free" }> {
  const now = new Date();

  // (0) Owner / admin ALWAYS get the top (unlimited) plan — never fall back to
  // "free". This keeps the owner's plan consistent everywhere (account page,
  // credit checks, middleware) regardless of whether a subscription row exists.
  const ownerRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const u = ownerRows[0];
  if (u && (u.role === "admin" || isOwnerEmail(u.email))) {
    const topRows = await db.select().from(subscriptionPlans).orderBy(desc(subscriptionPlans.sortOrder)).limit(1);
    if (topRows[0]) return { plan: topRows[0], source: "subscription" };
  }

  // (1) Admin / payment-activated subscription (authoritative).
  const subRows = await db
    .select({ plan: subscriptionPlans })
    .from(subscriptions)
    .innerJoin(subscriptionPlans, eq(subscriptions.planId, subscriptionPlans.id))
    .where(and(
      eq(subscriptions.userId, userId),
      eq(subscriptions.status, "active"),
      gte(subscriptions.endDate, now),
    ))
    .orderBy(desc(subscriptions.endDate))
    .limit(1);
  if (subRows[0]?.plan) return { plan: subRows[0].plan, source: "subscription" };

  // (2) Active redeemed code / Stripe-issued code.
  const codeRows = await db
    .select({ plan: subscriptionPlans })
    .from(subscriptionCodes)
    .innerJoin(subscriptionPlans, eq(subscriptionCodes.planId, subscriptionPlans.id))
    .where(and(
      eq(subscriptionCodes.usedBy, userId),
      isNotNull(subscriptionCodes.usedAt),
      gt(subscriptionCodes.expiresAt, now),
    ))
    .orderBy(desc(subscriptionCodes.expiresAt))
    .limit(1);
  if (codeRows[0]?.plan) return { plan: codeRows[0].plan, source: "code" };

  // (3) Fall back to the free plan.
  const freeRows = await db
    .select().from(subscriptionPlans)
    .where(eq(subscriptionPlans.name, "free"))
    .limit(1);
  return { plan: freeRows[0], source: "free" };
}

// ==================== Usage ====================
export async function getOrCreateDailyUsage(userId: number): Promise<UsageRecord> {
  const today = new Date().toISOString().split("T")[0];
  const existing = await db.select().from(usageRecords)
    .where(and(eq(usageRecords.userId, userId), eq(usageRecords.date, today))).limit(1);
  if (existing[0]) return existing[0];

  const result = await db.insert(usageRecords)
    .values({ userId, date: today, messageCount: 0, tokenCount: 0 })
    .returning();
  return result[0];
}

export async function incrementUsage(userId: number, tokens: number = 0): Promise<void> {
  const today = new Date().toISOString().split("T")[0];
  await db.update(usageRecords).set({
    messageCount: sql`${usageRecords.messageCount} + 1`,
    tokenCount: sql`${usageRecords.tokenCount} + ${tokens}`,
    updatedAt: new Date(),
  }).where(and(eq(usageRecords.userId, userId), eq(usageRecords.date, today)));
}

// ── تكلفة كل عملية بالنقاط ──
export const CREDIT_COSTS: Record<string, number> = {
  // دردشة
  "chat":               2,
  // وكيل الكود
  "agent_pipeline":     30,
  "agent_chat":         2,
  "agent_fix":          3,
  "agent_fixAll":       10,
  // غرفة المعارك
  "war_room":           10,
  // بيئة التطوير BYOC
  "byoc_analyze":       3,
  // الأعمال المكتبية
  "pptx_generate":      8,
  "report_generate":    8,
  "office_tool":        2,
  "excel_process":      3,
  "file_convert":       0,
  "doc_chat":           3,
  "smart_template":     3,
  // الاتصالات
  "telegram_msg":       1,
  // الهندسة العكسية
  "reverse_decompile":  5,
  "reverse_analyze":    3,
  "reverse_edit_session": 10,
  "reverse_ai_modify":  3,
  "reverse_ai_search":  2,
  "reverse_rebuild":    5,
  "reverse_clone":      15,
  // منشئ التطبيقات
  "app_generate":       10,
  "app_build":          15,
  "app_review":         5,
  "app_desktop":        8,
  // EA Factory
  "ea_analyze":         10,
  "ea_generate":        15,
  "ea_fix":             5,
  // الدراسات
  "study_generate":     15,
  "study_followup":     3,
  // مصنع البرومبت
  "prompt_generate":    5,
  "prompt_refine":      3,
  "prompt_test":        3,
  // التداول
  "trading_analyze":    5,
  "trading_autosignal": 8,
  "trading_execute":    2,
};

// ── فحص الرصيد قبل العملية ──
export async function checkCredits(
  userId: number,
  operation: string,
  userPlan?: { dailyCreditLimit: number },
  userRole?: string
): Promise<{ allowed: boolean; remaining: number; cost: number; message?: string }> {
  const cost = CREDIT_COSTS[operation] ?? 1;
  if (cost === 0) return { allowed: true, remaining: 999, cost: 0 };

  // المسؤول (admin) لديه نقاط غير محدودة
  if (userRole === "admin") {
    return { allowed: true, remaining: 9999, cost };
  }

  // تحقق من دور المستخدم من قاعدة البيانات إن لم يُعطَ
  const userRecord = await db.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
  if (userRecord[0]?.role === "admin") {
    return { allowed: true, remaining: 9999, cost };
  }

  const usage = await getOrCreateDailyUsage(userId);
  const todayCredits = usage.creditsUsed ?? 0;

  // احصل على الحد من الـ plan إذا لم يُعطَ — عبر المصدر الموحّد (اشتراك + كود).
  let dailyLimit = userPlan?.dailyCreditLimit ?? 50;
  if (!userPlan) {
    const effective = await getEffectivePlan(userId);
    dailyLimit = effective.plan?.dailyCreditLimit ?? 50;
  }

  const realLimit = dailyLimit === -1 ? Infinity : dailyLimit;
  if (todayCredits + cost > realLimit) {
    return {
      allowed: false,
      remaining: Math.max(0, realLimit === Infinity ? 9999 : realLimit - todayCredits),
      cost,
      message: `وصلت إلى حد النقاط اليومي (${realLimit} نقطة). يُجدد رصيدك غداً أو قم بالترقية.`,
    };
  }
  return { allowed: true, remaining: realLimit === Infinity ? 9999 : realLimit - todayCredits - cost, cost };
}

// ── خصم النقاط بعد العملية ──
export async function deductCredits(userId: number, operation: string): Promise<void> {
  const cost = CREDIT_COSTS[operation] ?? 1;
  if (cost === 0) return;
  const today = new Date().toISOString().split("T")[0];
  await db.update(usageRecords).set({
    creditsUsed: sql`${usageRecords.creditsUsed} + ${cost}`,
    messageCount: sql`${usageRecords.messageCount} + 1`,
    updatedAt: new Date(),
  }).where(and(eq(usageRecords.userId, userId), eq(usageRecords.date, today)));
}

// ==================== Admin Stats ====================
export async function getAdminStats() {
  const [totalUsers, totalConversations, totalMessages, recentUsers] = await Promise.all([
    db.select({ c: count() }).from(users),
    db.select({ c: count() }).from(conversations),
    db.select({ c: count() }).from(messages),
    db.select().from(users).orderBy(desc(users.createdAt)).limit(5),
  ]);

  return {
    totalUsers: totalUsers[0]?.c ?? 0,
    totalConversations: totalConversations[0]?.c ?? 0,
    totalMessages: totalMessages[0]?.c ?? 0,
    recentUsers,
  };
}

// ==================== Integrations ====================
export async function getUserIntegrations(userId: number): Promise<Integration[]> {
  return db.select().from(integrations).where(eq(integrations.userId, userId));
}

export async function connectIntegration(data: { userId: number; provider: string; accessToken: string; metadata?: Record<string, unknown> }): Promise<void> {
  await db.insert(integrations).values({
    userId: data.userId,
    provider: data.provider,
    accessToken: data.accessToken,
    metadata: data.metadata,
    isActive: true,
  }).onConflictDoUpdate({
    target: [integrations.userId, integrations.provider],
    set: {
      accessToken: data.accessToken,
      metadata: data.metadata,
      isActive: true,
      updatedAt: new Date(),
    },
  });
}

export async function disconnectIntegration(userId: number, provider: string): Promise<void> {
  await db.update(integrations)
    .set({ isActive: false, updatedAt: new Date() })
    .where(and(eq(integrations.userId, userId), eq(integrations.provider, provider)));
}

