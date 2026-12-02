/**
 * AI consensus + level helpers — the SINGLE source of truth shared by the
 * Telegram bot (telegram/bot.ts) and the web analysis (hayo/router.ts) so the
 * "مع AI" section behaves identically on both surfaces.
 *
 * The models each receive the full indicator/strategy/filter context, then this
 * reduces their independent answers to one plurality vote. A tie at the top =
 * "SPLIT" (no clear agreement → treated as wait). Works on any result object
 * that carries `{ signal, confidence }` (bot uses `signal`, web uses `signal`).
 */

export interface AiVote { signal: "BUY" | "SELL" | "HOLD" | string; confidence: number }
export interface AiConsensus {
  label: "BUY" | "SELL" | "HOLD" | "SPLIT";
  votes: number;      // how many models voted for the winning label (0 on SPLIT)
  answered: number;   // models that returned a usable BUY/SELL/HOLD
  avgConf: number;    // mean confidence of the winning voters (0-100)
  buys: number; sells: number; holds: number;
}

/**
 * Plurality vote across the AI answers. The answer with the MOST votes wins; a
 * tie at the top means no clear agreement → "SPLIT".
 */
export function aiConsensus(aiResults: AiVote[]): AiConsensus {
  const answered = aiResults.filter(r => r.signal === "BUY" || r.signal === "SELL" || r.signal === "HOLD");
  const buys = answered.filter(r => r.signal === "BUY").length;
  const sells = answered.filter(r => r.signal === "SELL").length;
  const holds = answered.length - buys - sells;
  const n = answered.length;
  const top = Math.max(buys, sells, holds);
  const leaders = ([["BUY", buys], ["SELL", sells], ["HOLD", holds]] as const).filter(([, v]) => v === top);
  const label: AiConsensus["label"] = n === 0 ? "HOLD" : leaders.length > 1 ? "SPLIT" : leaders[0][0];
  const voters = label === "SPLIT" ? answered : answered.filter(r => r.signal === label);
  const avgConf = voters.length ? Math.round(voters.reduce((a, r) => a + r.confidence, 0) / voters.length) : 0;
  return { label, votes: label === "SPLIT" ? 0 : voters.length, answered: n, avgConf, buys, sells, holds };
}

/** First number in an AI level string ("83910 - 83920" → 83910); NaN if none. */
export function firstNumber(v: unknown): number {
  const m = String(v ?? "").replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : NaN;
}

// Minimum AI models that must actually answer before an AI decision is trusted.
export const MIN_AI_ANSWERS = Math.max(1, Number(process.env.HAYO_MIN_AI_ANSWERS ?? 2));

/**
 * Sanity-check an AI's own entry/stop/target against its own direction. A model
 * frequently returns a stop on the WRONG side of entry (or a target that is not
 * beyond entry), which would be an instant loss if traded. Returns a problem
 * string in Arabic, or null when the levels are coherent / not all numeric.
 *
 *  BUY  → stop below entry, target above entry.
 *  SELL → stop above entry, target below entry.
 * Also flags a reward:risk below `minRr` (default 1.0 — the AI's own numbers).
 */
export function aiLevelsProblem(
  dir: "BUY" | "SELL",
  entryRaw: unknown, slRaw: unknown, tpRaw: unknown,
  minRr = 1.0,
): string | null {
  const e = firstNumber(entryRaw), s = firstNumber(slRaw), t = firstNumber(tpRaw);
  if (![e, s, t].every(isFinite)) return null;          // free-text levels → cannot judge
  const isBuy = dir === "BUY";
  if (isBuy && !(s < e)) return "وقف الخسارة ليس أسفل الدخول في صفقة شراء";
  if (isBuy && !(t > e)) return "الهدف ليس فوق الدخول في صفقة شراء";
  if (!isBuy && !(s > e)) return "وقف الخسارة ليس أعلى الدخول في صفقة بيع";
  if (!isBuy && !(t < e)) return "الهدف ليس تحت الدخول في صفقة بيع";
  const risk = Math.abs(e - s), reward = Math.abs(t - e);
  if (!(risk > 0)) return "مسافة وقف الخسارة صفر";
  const rr = reward / risk;
  if (rr < minRr) return `عائد:مخاطرة ${rr.toFixed(2)} أقل من ${minRr.toFixed(1)}`;
  return null;
}
