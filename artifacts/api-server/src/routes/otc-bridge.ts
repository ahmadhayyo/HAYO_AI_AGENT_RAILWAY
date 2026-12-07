/**
 * OTC browser bridge endpoints (public, authenticated by the per-user bridge token in the path).
 *
 *   POST /api/otc/ingest/:token   text/plain JSON {ticks?:[[asset,ts,price]], candles?:{asset,period,data}}
 *                                 sent with fetch(mode:"no-cors") from the owner's Quotex tab
 *   GET  /api/otc/relay/:token    tiny same-origin page: if Quotex's CSP blocks the direct fetch, the
 *                                 bridge opens this page and postMessages batches to it instead
 */
import { Router, type IRouter } from "express";
import express from "express";
import { bridgeIngest, verifyBridgeToken, OTC_PAIRS } from "../hayo/quotex-feed";

// The Quotex page reads our reply (the "want" list), so allow those origins. text/plain POST is a CORS
// "simple request": no preflight. The token in the path is still the only authorisation.
const QX_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*(quotex\.com|qxbroker\.com|market-qx\.pro)$/i;
const allowQuotex = (req: any, res: any) => {
  const o = String(req.headers.origin || "");
  if (QX_ORIGIN.test(o)) { res.setHeader("Access-Control-Allow-Origin", o); res.setHeader("Vary", "Origin"); }
};
import { bridgeScript, userScript } from "../hayo/otc-bridge-script";

const router: IRouter = Router();

router.options("/otc/ingest/:token", (req, res) => {
  allowQuotex(req, res); res.setHeader("Access-Control-Allow-Methods", "POST"); res.setHeader("Access-Control-Allow-Headers", "Content-Type"); res.status(204).end();
});
router.post("/otc/ingest/:token", express.text({ type: "*/*", limit: "2mb" }), (req, res) => {
  allowQuotex(req, res);
  const user = verifyBridgeToken(String(req.params.token));
  if (!user) { res.status(403).end(); return; }
  let body: any = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { res.status(400).end(); return; } }
  const r = bridgeIngest(body);
  res.json({ ok: true, ...r });
});

const originOf = (req: any) => `${String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0]}://${req.get("host")}`;
const assetsList = () => Object.values(OTC_PAIRS).map(p => p.asset);

// copy-paste script (DevTools console)
router.get("/otc/script/:token", (req, res) => {
  const token = String(req.params.token);
  if (!verifyBridgeToken(token)) { res.status(403).end(); return; }
  res.setHeader("Content-Type", "text/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(bridgeScript(originOf(req), token, assetsList()));
});

// auto-running userscript — the URL ends in .user.js so Tampermonkey offers a one-tap install
router.get("/otc/u/:token/hayo-otc.user.js", (req, res) => {
  const token = String(req.params.token);
  if (!verifyBridgeToken(token)) { res.status(403).end(); return; }
  res.setHeader("Content-Type", "text/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(userScript(originOf(req), token, assetsList()));
});

router.get("/otc/relay/:token", (req, res) => {
  const token = String(req.params.token);
  if (!verifyBridgeToken(token)) { res.status(403).send("invalid bridge token"); return; }
  const url = `/api/otc/ingest/${encodeURIComponent(token)}`;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html><meta charset="utf-8"><title>HAYO OTC relay</title>
<body style="font:14px sans-serif;background:#0b0b0d;color:#ddd;padding:16px">
<b>HAYO · OTC relay</b><div id="s">waiting for Quotex…</div>
<p style="color:#888">Keep this small window open while the bot uses OTC.</p>
<script>
let n=0;window.addEventListener("message",e=>{
 if(!/(^|\\.)(quotex\\.com|qxbroker\\.com|market-qx\\.pro)$/.test(new URL(e.origin).hostname))return;
 fetch(${JSON.stringify(url)},{method:"POST",headers:{"Content-Type":"text/plain"},body:JSON.stringify(e.data)})
  .then(()=>{n++;document.getElementById("s").textContent="relayed "+n+" batches";});
});
</script></body>`);
});

export default router;
