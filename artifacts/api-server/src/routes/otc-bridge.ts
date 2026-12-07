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
import { bridgeIngest, verifyBridgeToken } from "../hayo/quotex-feed";

const router: IRouter = Router();

router.post("/otc/ingest/:token", express.text({ type: "*/*", limit: "2mb" }), (req, res) => {
  const user = verifyBridgeToken(String(req.params.token));
  if (!user) { res.status(403).end(); return; }
  let body: any = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { res.status(400).end(); return; } }
  const r = bridgeIngest(body);
  res.json({ ok: true, ...r });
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
