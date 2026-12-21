import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

type Market = "all" | "live" | "otc";
export const telegramState = {
  market: "all" as Market,
  lastSent: 0,
  latencyMs: 0,
  lastFailure: 0,
  error: "",
  ready: false,
};
const seen = new Map<string, number>();
let init: Promise<void> | undefined;
export function initDelivery() {
  if (!init)
    init = (async () => {
      if (db) {
        await db.execute(
          sql.raw(`CREATE TABLE IF NOT EXISTS "superDelivery" (
        k text PRIMARY KEY, state text NOT NULL, at_ms bigint NOT NULL, elapsed_ms integer, attempts integer DEFAULT 0
      )`),
        );
        const r: any = await db.execute(sql`SELECT k,state,at_ms,elapsed_ms FROM "superDelivery"
        WHERE k='market' OR (state='sent' AND k=(SELECT k FROM "superDelivery" WHERE state='sent' ORDER BY at_ms DESC LIMIT 1))`);
        for (const row of r.rows ?? r) {
          if (row.k === "market") telegramState.market = row.state;
          else {
            telegramState.lastSent = Number(row.at_ms);
            telegramState.latencyMs = Number(row.elapsed_ms);
          }
        }
      }
      telegramState.ready = true;
    })().catch((e) => {
      init = undefined;
      telegramState.error = "تعذّر تجهيز سجل الإرسال";
      throw e;
    });
  return init;
}
export async function setTelegramMarket(m: Market) {
  await initDelivery();
  if (db)
    await db.execute(sql`INSERT INTO "superDelivery"(k,state,at_ms) VALUES('market',${m},${Date.now()})
    ON CONFLICT(k) DO UPDATE SET state=EXCLUDED.state,at_ms=EXCLUDED.at_ms`);
  telegramState.market = m;
}
export function acceptsMarket(pair: string, m: Market) {
  return m === "all" || pair.endsWith("_OTC") === (m === "otc");
}
// Claim before sending. On ambiguous network failure, avoid duplicating a possibly delivered message.
export async function deliver(
  key: string,
  pair: string,
  at: number,
  expires: number,
  valid: () => boolean,
  send: () => Promise<unknown>,
) {
  await initDelivery();
  if (!acceptsMarket(pair, telegramState.market)) return;
  if (db) {
    const r: any = await db.execute(sql`INSERT INTO "superDelivery"(k,state,at_ms) VALUES(${key},'pending',${at})
      ON CONFLICT(k) DO NOTHING RETURNING k`);
    if (!(r.rows ?? r).length) return;
  } else {
    for (const [k, end] of seen) if (end <= Date.now()) seen.delete(k);
    if (seen.has(key)) return;
    seen.set(key, expires);
  }
  let status = "expired",
    attempts = 0;
  for (let i = 0; i < 2; i++) {
    if (Date.now() >= expires || !valid() || !acceptsMarket(pair, telegramState.market)) break;
    attempts++;
    try {
      await send();
      status = "sent";
      break;
    } catch (e: any) {
      const code = Number(e?.response?.statusCode ?? 0);
      status = "failed";
      const delay = code === 429 ? Number(e?.response?.body?.parameters?.retry_after ?? 1) * 1000 : 500;
      if (
        i ||
        !(code === 429 || code >= 500 || ["ENOTFOUND", "ECONNREFUSED"].includes(e?.code)) ||
        Date.now() + delay >= expires
      )
        break;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  const now = Date.now(),
    elapsed = now - at;
  if (status === "sent") {
    telegramState.lastSent = now;
    telegramState.latencyMs = elapsed;
    telegramState.error = "";
  } else {
    telegramState.lastFailure = now;
    telegramState.error = status === "expired" ? "انتهت صلاحية الإشارة" : "تعذّر تأكيد الإرسال";
  }
  if (db)
    await db.execute(
      sql`UPDATE "superDelivery" SET state=${status},at_ms=${now},elapsed_ms=${elapsed},attempts=${attempts} WHERE k=${key}`,
    );
}
