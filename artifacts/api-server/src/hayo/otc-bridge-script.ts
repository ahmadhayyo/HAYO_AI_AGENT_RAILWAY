/**
 * OTC browser-bridge script generators — ONE source for the copy-paste script and the
 * auto-running userscript (Tampermonkey / Firefox Android). Quotex is behind Cloudflare, which
 * blocks every non-browser client, so the owner's logged-in Quotex page opens the Quotex socket
 * itself and forwards OTC ticks + candles here. Read-only: never places a trade.
 *
 * Written with String.raw so a regex/escape in the page code is emitted exactly as typed
 * (v1.1 shipped a literal newline inside a regex and never ran).
 *
 * Robustness (v1.4):
 *  - sends never give up: bounded outbox, retry with backoff; a failed CORS read falls back to a
 *    no-cors send (data still delivered). The pop-up relay is used ONLY on desktop and ONLY after a
 *    real CSP block of our origin — never on a phone (pop-ups are blocked there).
 *  - socket: reconnect with backoff, watchdog closes a silent socket after 30 s, immediate
 *    reconnect when the page becomes visible / comes online, session token re-read on every connect.
 *  - heartbeat every 10 s (socket state + counters) so the server can tell "page alive, Quotex quiet"
 *    from "page gone", and logs one diagnostic line per minute.
 *  - on-demand: the server's reply lists assets/periods the bot needs now; the page follows them and
 *    loads that history at once.
 */
export const BRIDGE_VERSION = "1.4";

export function bridgeScript(origin: string, token: string, assets: string[]): string {
  return String.raw`(()=>{const O=${JSON.stringify(origin)},T=${JSON.stringify(token)},A=${JSON.stringify(assets)},V=${JSON.stringify(BRIDGE_VERSION)},U=O+"/api/otc/ingest/"+T,R=O+"/api/otc/relay/"+T;
if(window.__hayoOtc){console.log("HAYO OTC bridge already running");return}window.__hayoOtc=V;
const S=new Set(A),P=[5,10,15,30,60,300,900,3600],mobile=/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
const D={v:V,opens:0,closes:0,codes:{},rejects:0,sendFail:0,ev:{}};
let nextHistory=Date.now()*100;
let ws=null,authed=false,lastMsg=0,lastPing=0,pingMs=24e3,backoff=1e3,retryT=0,hp={},hk=0,q=[],lastFlush=0,hiddenAt=0;
let out=[],sending=false,backS=1e3,csp=false,pop=null,popAt=0;
document.addEventListener("securitypolicyviolation",e=>{if(String(e.blockedURI||"").indexOf(O)===0)csp=true});
const relay=s=>{if(mobile)return false;if(!pop||pop.closed){pop=window.open(R,"hayo_otc_relay","width=360,height=200");popAt=Date.now();if(!pop)return false}
const f=()=>{try{pop.postMessage(JSON.parse(s),O)}catch(_){}};Date.now()-popAt<2500?setTimeout(f,2500):f();return true};
const recentFollow=new Map();
const reply=j=>{if(!j||!authed)return;(j.want||[]).forEach(a=>{if(!S.has(a)||Date.now()-(recentFollow.get(a)||0)<15000)return;recentFollow.set(a,Date.now());follow(a)});(j.hist||[]).forEach((x,i)=>{if(S.has(x[0])&&P.includes(x[1]))histP(x[0],x[1],i*150)})};
const done=(j,s)=>{if(out[0]===s)out.shift();sending=false;backS=1e3;reply(j);pump()};
const pump=()=>{if(sending||!out.length)return;const s=out[0];sending=true;
if(csp&&relay(s)){out.shift();sending=false;return pump()}
const retry=()=>{D.sendFail++;sending=false;setTimeout(pump,backS);backS=Math.min(backS*2,15e3)};
fetch(U,{method:"POST",headers:{"Content-Type":"text/plain"},body:s,credentials:"omit",signal:AbortSignal.timeout(8000),keepalive:s.length<6e4})
.then(r=>{if(r.ok)return r.json().catch(()=>null).then(j=>done(j,s));if(r.status===403){out=[];sending=false;console.warn("HAYO: bridge token rejected, reinstall the script from the bot");return}retry()},
/* network/CORS failure only: send blind (opaque), the data still arrives */
()=>fetch(U,{method:"POST",mode:"no-cors",signal:AbortSignal.timeout(8000),headers:{"Content-Type":"text/plain"},body:s,credentials:"omit"}).then(()=>done(null,s),retry))};
const post=b=>{out.push(JSON.stringify(b));if(out.length>40)out.splice(0,out.length-40);pump()};
const flush=()=>{if(q.length){post({ticks:q});q=[]}lastFlush=Date.now()};
const send=m=>{if(ws&&ws.readyState===1){ws.send(m);return true}return false};
const follow=a=>{send('42["instruments/update",'+JSON.stringify({asset:a,period:60})+"]");send('42["depth/follow",'+JSON.stringify(a)+"]")};
const histP=(a,p,delay)=>{const i=++nextHistory;hp[i]=p;setTimeout(()=>send('42["history/load",'+JSON.stringify({asset:a,index:i,time:Math.floor(Date.now()/1e3),offset:p*300,period:p})+"]"),delay)};
const hist=()=>{let k=0;S.forEach(a=>P.forEach(p=>histP(a,p,(k++)*150)))};
const sched=()=>{clearTimeout(retryT);retryT=setTimeout(go,backoff);backoff=Math.min(backoff*2,15e3)};
function go(){clearTimeout(retryT);retryT=0;if(ws&&ws.readyState<2)return;
const tok=window.settings&&window.settings.token;if(!tok){retryT=setTimeout(go,3e3);return}
authed=false;try{ws=new WebSocket("wss://ws2."+location.hostname.replace(/^www\./,"")+"/socket.io/?EIO=3&transport=websocket")}catch(_){return sched()}
ws.binaryType="arraybuffer";lastMsg=Date.now();
ws.onopen=()=>{D.opens++;lastPing=Date.now();send('42["authorization",'+JSON.stringify({session:tok,isDemo:1,tournamentId:0})+"]")};
ws.onerror=()=>{try{ws.close()}catch(_){}};
ws.onclose=e=>{D.closes++;D.codes[e.code]=(D.codes[e.code]||0)+1;authed=false;sched()};
ws.onmessage=e=>{lastMsg=Date.now();let s=typeof e.data=="string"?e.data:new TextDecoder().decode(e.data);if(s.charCodeAt(0)===4)s=s.slice(1);
const n=s.match(/^\d+-?\["([^"]{1,40})"/);if(n&&Object.keys(D.ev).length<25)D.ev[n[1]]=(D.ev[n[1]]||0)+1;else if(n&&D.ev[n[1]])D.ev[n[1]]++;
if(s[0]==="0"){try{pingMs=(JSON.parse(s.slice(1)).pingInterval||25e3)-1e3}catch(_){}return}
if(s.includes("s_authorization")){authed=true;backoff=1e3;send('42["instruments/get"]');S.forEach(follow);hist();console.log("%cHAYO OTC bridge v"+V+": connected","color:#0c0;font-weight:bold");return}
if(s.includes("authorization/reject")){D.rejects++;console.warn("HAYO: Quotex rejected the session, retrying with a fresh token");try{ws.close()}catch(_){}return}
const i=s.search(/[\[{]/);if(i<0)return;let d;try{d=JSON.parse(s.slice(i))}catch(_){return}
if(Array.isArray(d)&&typeof d[0]=="string"&&Array.isArray(d[1])&&Array.isArray(d[1][0]))d=d[1];
if(Array.isArray(d)&&Array.isArray(d[0])&&typeof d[0][0]=="string"){for(const r of d)q.push([r[0],r[1],r[2]]);if(Date.now()-lastFlush>800)flush();return}
if(Array.isArray(d)&&Array.isArray(d[0])&&typeof d[0][1]=="string"&&d[0].length>14){const L=d.filter(r=>Array.isArray(r)&&/_otc$/i.test(r[1]||""));
post({instruments:L.map(r=>[r[1],r[14]===true||r[14]===1||r[14]==="1",String(r[2]||"").replace(/\s+/g," ")])});let k=0;for(const r of L)if(r[14]&&A.includes(r[1])&&!S.has(r[1])){S.add(r[1]);follow(r[1]);P.forEach(p=>histP(r[1],p,(k++)*150))}return}
const o=Array.isArray(d)&&typeof d[0]=="string"?d[1]:Array.isArray(d)&&d.length===1?d[0]:d;
if(o&&o.asset&&(o.data||o.candles)){const per=o.period||hp[o.index]||60;delete hp[o.index];post({candles:{asset:o.asset,period:per,data:o.data||o.candles}})}}}
const wake=()=>{if(document.visibilityState==="hidden"){hiddenAt=Date.now();return}
const away=hiddenAt?Date.now()-hiddenAt:0;hiddenAt=0;if(!ws||ws.readyState>1){backoff=1e3;go()}else if(away>6e4&&authed)hist();pump()};
document.addEventListener("visibilitychange",wake);window.addEventListener("online",wake);window.addEventListener("pageshow",wake);window.addEventListener("focus",wake);
setInterval(()=>{const now=Date.now();
if(ws&&ws.readyState===1){if(now-lastPing>=pingMs){lastPing=now;send("2")}if(now-lastMsg>3e4){try{ws.close()}catch(_){}}}
else if(!retryT&&(!ws||ws.readyState===3))go()},5e3);
setInterval(flush,1e3);setInterval(()=>authed&&send('42["tick"]'),5e3);
setInterval(()=>post({hb:{ws:authed&&ws&&ws.readyState===1?1:0,vis:document.visibilityState,diag:D}}),1e4);
setInterval(()=>authed&&hist(),6e5);setInterval(()=>authed&&send('42["instruments/get"]'),6e4);
go()})();`;
}

/** Userscript: auto-runs the bridge on every Quotex page + a "🤖 البوت" panel (bot in an iframe). */
export function userScript(origin: string, token: string, assets: string[]): string {
  return String.raw`// ==UserScript==
// @name         HAYO OTC Bridge
// @namespace    hayo-ai
// @version      ${BRIDGE_VERSION}
// @updateURL    ${origin}/api/otc/u/${token}/hayo-otc.user.js
// @downloadURL  ${origin}/api/otc/u/${token}/hayo-otc.user.js
// @description  Sends Quotex OTC prices to your HAYO signal bot (read-only) and opens the bot inside Quotex.
// @match        https://quotex.com/*
// @match        https://*.quotex.com/*
// @match        https://qxbroker.com/*
// @match        https://*.qxbroker.com/*
// @match        https://market-qx.pro/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==
(function(){
  const O=${JSON.stringify(origin)};
  ${bridgeScript(origin, token, assets)}
  function panel(){
    if(!document.body){return setTimeout(panel,500)}
    if(document.getElementById("hayo-bot-btn"))return;
    const b=document.createElement("button");b.id="hayo-bot-btn";b.textContent="🤖 البوت";
    Object.assign(b.style,{position:"fixed",bottom:"96px",left:"12px",zIndex:"2147483647",padding:"10px 14px",borderRadius:"14px",background:"#f97316",color:"#000",fontWeight:"700",fontSize:"15px",border:"none",boxShadow:"0 4px 16px rgba(0,0,0,.45)"});
    let f=null;
    b.onclick=()=>{
      if(f){const hide=f.style.display!=="none";f.style.display=hide?"none":"block";b.textContent=hide?"🤖 البوت":"✕ إغلاق";return}
      f=document.createElement("iframe");f.src=O+"/trading/bot?inqx=1";f.allow="clipboard-write; vibrate";
      Object.assign(f.style,{position:"fixed",left:"0",right:"0",bottom:"0",width:"100%",height:"80vh",zIndex:"2147483646",border:"none",borderTop:"2px solid #f97316",borderRadius:"16px 16px 0 0",background:"#0b0b0d"});
      document.body.appendChild(f);b.textContent="✕ إغلاق";
    };
    document.body.appendChild(b);
  }
  panel();
  // SPA navigation can rebuild the body: keep the button present
  setInterval(()=>{if(!document.getElementById("hayo-bot-btn"))panel()},5000);
})();
`;
}
