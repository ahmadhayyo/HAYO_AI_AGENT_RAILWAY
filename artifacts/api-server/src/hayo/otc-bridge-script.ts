/**
 * OTC browser-bridge script generators — ONE source for the copy-paste script and the
 * auto-running userscript (Tampermonkey / Firefox Android). Quotex is behind Cloudflare, which
 * blocks every non-browser client, so the owner's logged-in Quotex page opens the Quotex socket
 * itself and forwards OTC ticks + candles here. Read-only: never places a trade.
 */
export function bridgeScript(origin: string, token: string, assets: string[]): string {
  return `(()=>{const O=${JSON.stringify(origin)},T=${JSON.stringify(token)},A=${JSON.stringify(assets)},U=O+"/api/otc/ingest/"+T,R=O+"/api/otc/relay/"+T;
if(window.__hayoOtc){console.log("HAYO OTC bridge already running");return}window.__hayoOtc=1;
let ws,q=[],last=0,pop=null,popAt=0,direct=true,hp={},pingMs=24e3;const S=new Set(A);const P=[5,10,15,30,60,300,900,3600];
const post=b=>{const s=JSON.stringify(b);if(direct){fetch(U,{method:"POST",mode:"no-cors",headers:{"Content-Type":"text/plain"},body:s}).catch(()=>{direct=false;console.log("HAYO: direct send blocked by the page, using the relay window");post(b)});return}
if(!pop||pop.closed){pop=window.open(R,"hayo_otc_relay","width=360,height=200");popAt=Date.now();if(!pop){console.warn("HAYO: allow pop-ups for this site, then run the script again");return}}
const send=()=>{try{pop.postMessage(b,O)}catch(_){}};Date.now()-popAt<2500?setTimeout(send,2500):send()};
const flush=()=>{if(q.length){post({ticks:q});q=[]}last=Date.now()};
const histOne=(a,k)=>P.forEach((p,j)=>{const i=Date.now()*100+k*P.length+j;hp[i]=p;setTimeout(()=>ws&&ws.readyState===1&&ws.send('42["history/load",'+JSON.stringify({asset:a,index:i,time:Math.floor(Date.now()/1e3),offset:p*300,period:p})+"]"),(k*P.length+j)*150)});
const hist=()=>[...S].forEach((a,k)=>histOne(a,k));
const sub=a=>ws&&ws.readyState===1&&ws.send('42["instruments/update",'+JSON.stringify({asset:a,period:60})+"]");
function go(){ws=new WebSocket("wss://ws2."+location.hostname.replace(/^www\\./,"")+"/socket.io/?EIO=3&transport=websocket");ws.binaryType="arraybuffer";
ws.onopen=()=>ws.send('42["authorization",'+JSON.stringify({session:window.settings.token,isDemo:1,tournamentId:0})+"]");
ws.onmessage=e=>{let s=typeof e.data=="string"?e.data:new TextDecoder().decode(e.data);if(s.charCodeAt(0)===4)s=s.slice(1);
if(s[0]==="0"){try{pingMs=(JSON.parse(s.slice(1)).pingInterval||25e3)-1e3}catch(_){}return}
if(s.includes("s_authorization")){ws.send('42["instruments/get"]');S.forEach(sub);hist();console.log("%\\cHAYO OTC bridge: connected — keep this tab open","color:#0c0;font-weight:bold");return}
if(s.includes("authorization/reject")){console.warn("HAYO: Quotex rejected the session — reload the Quotex page and paste the script again");return}
const i=s.search(/[\\[{]/);if(i<0)return;let d;try{d=JSON.parse(s.slice(i))}catch(_){return}
if(Array.isArray(d)&&typeof d[0]=="string"&&Array.isArray(d[1])&&Array.isArray(d[1][0]))d=d[1];
if(Array.isArray(d)&&Array.isArray(d[0])&&typeof d[0][0]=="string"){for(const r of d)q.push([r[0],r[1],r[2]]);if(Date.now()-last>800)flush();return}
if(Array.isArray(d)&&Array.isArray(d[0])&&typeof d[0][1]=="string"&&d[0].length>14){const L=d.filter(r=>Array.isArray(r)&&/_otc$/i.test(r[1]||""));post({instruments:L.map(r=>[r[1],!!r[14],String(r[2]||"").replace(/\s+/g," ")])});let k=0;for(const r of L)if(r[14]&&!S.has(r[1])){S.add(r[1]);sub(r[1]);histOne(r[1],k++)}return}
const o=Array.isArray(d)&&typeof d[0]=="string"?d[1]:Array.isArray(d)&&d.length===1?d[0]:d;
if(o&&o.asset&&(o.data||o.candles))post({candles:{asset:o.asset,period:o.period||hp[o.index]||60,data:o.data||o.candles}})};
ws.onclose=()=>setTimeout(go,3e3)}
go();setInterval(flush,1e3);setInterval(()=>ws&&ws.readyState===1&&ws.send("2"),pingMs);setInterval(()=>ws&&ws.readyState===1&&ws.send('42["tick"]'),5e3);setInterval(hist,6e5);setInterval(()=>ws&&ws.readyState===1&&ws.send('42["instruments/get"]'),6e4)})();`;
}

/** Userscript: auto-runs the bridge on every Quotex trade page + a "🤖 البوت" panel (bot in an iframe). */
export function userScript(origin: string, token: string, assets: string[]): string {
  return `// ==UserScript==
// @name         HAYO OTC Bridge
// @namespace    hayo-ai
// @version      1.2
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
// ==/UserScript==
(function(){
  const O=${JSON.stringify(origin)};
  const start=()=>{${bridgeScript(origin, token, assets)}};
  function panel(){
    if(document.getElementById("hayo-bot-btn"))return;
    const b=document.createElement("button");b.id="hayo-bot-btn";b.textContent="🤖 البوت";
    Object.assign(b.style,{position:"fixed",bottom:"96px",left:"12px",zIndex:"2147483647",padding:"10px 14px",borderRadius:"14px",background:"#f97316",color:"#000",fontWeight:"700",fontSize:"15px",border:"none",boxShadow:"0 4px 16px rgba(0,0,0,.45)"});
    let f=null;
    b.onclick=()=>{
      if(f){const hide=f.style.display!=="none";f.style.display=hide?"none":"block";b.textContent=hide?"🤖 البوت":"✕ إغلاق";return}
      f=document.createElement("iframe");f.src=O+"/trading/bot";f.allow="clipboard-write; vibrate";
      Object.assign(f.style,{position:"fixed",left:"0",right:"0",bottom:"0",width:"100%",height:"80vh",zIndex:"2147483646",border:"none",borderTop:"2px solid #f97316",borderRadius:"16px 16px 0 0",background:"#0b0b0d"});
      document.body.appendChild(f);b.textContent="✕ إغلاق";
    };
    document.body.appendChild(b);
  }
  let n=0;const t=setInterval(()=>{
    if(window.settings&&window.settings.token){clearInterval(t);start();panel();}
    else if(++n>180)clearInterval(t);
  },1000);
})();
`;
}
