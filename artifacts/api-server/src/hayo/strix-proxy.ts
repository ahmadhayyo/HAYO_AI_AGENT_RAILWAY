// Strix proxy — bridges the reverse-engineering page (on Railway) to the local
// Strix pentest engine running on the owner's PC, reached through a Cloudflare
// tunnel. The engine auto-registers its current tunnel URL here on startup
// (token-authed), and the browser's scan requests are proxied to it.
//
// Nothing is simulated: every scan runs the real Strix agents in Docker on the
// owner's machine and returns real, validated findings.
import { Router, type IRouter, type Request, type Response } from "express";
import { Readable } from "node:stream";

const SHARED = process.env.STRIX_WRAPPER_TOKEN || "";

// Current engine endpoint, set by the engine's self-registration.
let engine: { url: string; at: number } = { url: "", at: 0 };

function engineUrl(p: string): string {
  return engine.url.replace(/\/$/, "") + p;
}
async function engineFetch(p: string, init?: RequestInit): Promise<globalThis.Response> {
  if (!engine.url) throw new Error("engine offline");
  return fetch(engineUrl(p), {
    ...init,
    headers: { ...(init?.headers || {}), Authorization: "Bearer " + SHARED },
  });
}

// ── Public router: the engine registers its tunnel URL here (shared-token auth) ──
export const strixPublicRouter: IRouter = Router();
strixPublicRouter.post("/strix/register", (req: Request, res: Response) => {
  if (!SHARED || req.headers.authorization !== "Bearer " + SHARED) {
    return res.status(401).json({ error: "unauthorized" });
  }
  const url = (req.body?.url ?? "").toString().trim();
  if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: "valid url required" });
  engine = { url: url.replace(/\/$/, ""), at: Date.now() };
  return res.json({ ok: true });
});

// ── User router (mounted behind requireAuth + canUseReverse) ──
export const strixUserRouter: IRouter = Router();

strixUserRouter.get("/strix/engine", (_req, res) => {
  res.json({
    online: !!engine.url,
    registeredAt: engine.at || null,
    // never expose the full tunnel URL to the browser
    host: engine.url ? new URL(engine.url).host.slice(0, 18) + "…" : null,
  });
});

strixUserRouter.get("/strix/health", async (_req, res) => {
  try {
    const r = await engineFetch("/api/health");
    res.status(r.status).json(await r.json());
  } catch {
    res.status(503).json({ ok: false, error: "engine offline — start the Strix engine on your PC" });
  }
});

strixUserRouter.post("/strix/scan", async (req, res) => {
  try {
    const r = await engineFetch("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body || {}),
    });
    res.status(r.status).json(await r.json());
  } catch {
    res.status(503).json({ error: "engine offline" });
  }
});

strixUserRouter.get("/strix/scan/:id", async (req, res) => {
  try {
    const r = await engineFetch("/api/scan/" + encodeURIComponent(req.params.id));
    res.status(r.status).json(await r.json());
  } catch {
    res.status(503).json({ error: "engine offline" });
  }
});

strixUserRouter.post("/strix/scan/:id/stop", async (req, res) => {
  try {
    const r = await engineFetch("/api/scan/" + encodeURIComponent(req.params.id) + "/stop", { method: "POST" });
    res.status(r.status).json(await r.json());
  } catch {
    res.status(503).json({ error: "engine offline" });
  }
});

// SSE: proxy the engine's live scan stream straight through to the browser.
strixUserRouter.get("/strix/scan/:id/stream", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  try {
    const r = await engineFetch("/api/scan/" + encodeURIComponent(req.params.id) + "/stream");
    if (!r.ok || !r.body) {
      res.write(`data: ${JSON.stringify({ type: "error", message: "engine returned " + r.status })}\n\n`);
      return res.end();
    }
    const nodeStream = Readable.fromWeb(r.body as any);
    req.on("close", () => nodeStream.destroy());
    nodeStream.pipe(res);
  } catch {
    res.write(`data: ${JSON.stringify({ type: "error", message: "engine offline" })}\n\n`);
    res.end();
  }
});
