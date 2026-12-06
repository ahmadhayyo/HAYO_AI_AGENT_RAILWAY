/*
 * HAYO AI — RE:PLATFORM v4.0
 * Tab 1: تحليل  Tab 2: استنساخ  Tab 3: تحرير & بناء  Tab 4: استخبارات  Tab 5: طب شرعي
 * Formats: APK·EXE·DLL·MSI·EX4/5·IPA·JAR·AAR·DEX·SO·WASM
 */
import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import Editor, { DiffEditor } from "@monaco-editor/react";
import DashboardLayout from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { Link } from "wouter";
import { useTranslation } from "react-i18next";
import { trpc } from "@/lib/trpc";
import {
  Upload, FileCode2, FolderOpen, ChevronRight, ChevronDown,
  Download, Bot, Copy, Loader2, X, CheckCircle2,
  Info, Lock, Unlock, ScanSearch, Package, Cpu,
  Shield, BookOpen, Wrench, Archive, FileJson,
  Search, Save, Hammer, Binary, AlertTriangle, Bug,
  Dot, CheckCheck, Undo2, Sparkles, Eye, Zap,
  GitBranch, Globe, Key, Terminal, Scan, Fingerprint,
  ToggleLeft, ToggleRight, Rocket, Flame, Settings,
  Keyboard, Database, Activity, TrendingUp, BarChart3, Code,
  Microscope, Network, FileSearch, Diff, Layers, FileOutput, FileText,
  ArrowUpDown, Braces, Hash, Link2, Monitor, Cloud, Wallet, type LucideIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

// ═══ Types ═══
interface DecompiledFile { path:string; name:string; extension:string; size:number; content?:string; isBinary:boolean; }
interface FileTreeNode { name:string; path:string; type:"file"|"folder"; size?:number; children?:FileTreeNode[]; }
interface VulnerabilityFinding { severity:"critical"|"high"|"medium"|"low"|"info"; category:string; title:string; description:string; evidence:string[]; }
interface DecompileResult { success:boolean; fileType:string; totalFiles:number; totalSize:number; structure:FileTreeNode[]; files:DecompiledFile[]; manifest?:any; metadata?:any; downloadId?:string; error?:string; analysisAvailable:boolean; vulnerabilities?:VulnerabilityFinding[]; formatLabel?:string; }
interface EditSession { sessionId:string; structure:FileTreeNode[]; fileCount:number; apkToolAvailable:boolean; usedApkTool:boolean; fileType?:string; }
interface IntelReport { ssl:string[]; root:string[]; crypto:string[]; secrets:string[]; urls:string[]; summary:string; }
// Payload passed from other reverse-engineering tabs into the Strix pentest tab.
type StrixPrefill={ target?:string; targetType?:"url"|"domain"|"ip"|"path"|"apispec"; instruction?:string; files?:{name:string;dataB64:string;size:number}[]; sourceFiles?:{path:string;contentB64:string}[]; autostart?:boolean; };
function b64utf8(s:string){ try{ return btoa(unescape(encodeURIComponent(s))); }catch{ return btoa(s); } }
// Unified findings aggregation across all reverse-engineering sections.
type UFinding={source:string;severity:"critical"|"high"|"medium"|"low"|"info";title:string;detail:string};
function normSev(s:any):UFinding["severity"]{ const v=String(s||"").toLowerCase(); if(v.includes("crit"))return "critical"; if(v==="high"||v.includes("high"))return "high"; if(v.includes("med"))return "medium"; if(v==="low"||v.includes("low"))return "low"; return "info"; }
function collectFindings(obj:any,source:string,out:UFinding[],depth=0,seen:Set<any>=new Set()):UFinding[]{
  if(!obj||typeof obj!=="object"||depth>5||seen.has(obj)) return out;
  seen.add(obj);
  if(Array.isArray(obj)){ for(const it of obj) collectFindings(it,source,out,depth+1,seen); return out; }
  if(typeof obj.severity==="string"&&(obj.title||obj.category||obj.value||obj.detail||obj.description||obj.name)){
    out.push({ source, severity:normSev(obj.severity),
      title:String(obj.title||obj.name||obj.category||obj.value||"ثغرة").slice(0,180),
      detail:String(obj.description||obj.detail||(Array.isArray(obj.evidence)?obj.evidence.join(" · "):"")||"").slice(0,600) });
  }
  for(const k of Object.keys(obj)){ const v=(obj as any)[k]; if(v&&typeof v==="object") collectFindings(v,source,out,depth+1,seen); }
  return out;
}
interface SmartModifyResult { modifications:Array<{filePath:string;explanation:string;originalSnippet:string;modifiedSnippet:string}>; summary:string; filesModified:number; }

// ═══ Constants ═══
const ALL_FORMATS = ["apk","exe","dll","msi","ex4","ex5","ipa","jar","aar","dex","so","wasm"] as const;
const ACCEPT_STR = ALL_FORMATS.map(f=>`.${f}`).join(",");
const FMT_ICON:Record<string,string> = {apk:"🤖",exe:"🖥️",dll:"⚙️",msi:"📦",ex4:"📈",ex5:"📊",ipa:"🍎",jar:"☕",aar:"🟢",dex:"🔵",so:"🔧",wasm:"🌐"};
const FMT_LABEL:Record<string,string> = {apk:"Android APK",exe:"Windows EXE",dll:"Windows DLL",msi:"Windows MSI",ex4:"MetaTrader 4",ex5:"MetaTrader 5",ipa:"iOS IPA",jar:"Java JAR",aar:"Android AAR",dex:"Dalvik DEX",so:"Linux SO/ELF",wasm:"WebAssembly"};
const DANGER_PERMS = new Set(["READ_CONTACTS","WRITE_CONTACTS","READ_SMS","SEND_SMS","READ_PHONE_STATE","CALL_PHONE","ACCESS_FINE_LOCATION","CAMERA","RECORD_AUDIO","READ_EXTERNAL_STORAGE","WRITE_EXTERNAL_STORAGE","USE_BIOMETRIC"]);

const LiveTerminal = ({ sseUrl, onComplete, onResult }: { sseUrl: string; onComplete?: () => void; onResult?: (data: any) => void }) => {
  const [logs, setLogs] = useState<string[]>([]);
  const [done, setDone] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setLogs([]);setDone(false);
    const eventSource = new EventSource(sseUrl);
    eventSource.addEventListener("result", (e: any) => {
      try { if (onResult) onResult(JSON.parse(e.data)); } catch {}
    });
    eventSource.onmessage = (e) => {
      setLogs(prev => [...prev, e.data]);
      if (e.data.startsWith("[DONE]") || e.data.startsWith("[ERROR]")) {
        setDone(true);
        eventSource.close();
        if (onComplete) onComplete();
      }
    };
    eventSource.onerror = () => { eventSource.close(); setLogs(prev => [...prev, "[ERROR] انقطع الاتصال"]); setDone(true); };
    return () => eventSource.close();
  }, [sseUrl]);
  useEffect(() => { scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight); }, [logs]);
  return (
    <div ref={scrollRef} className="bg-black text-green-400 font-mono text-xs p-4 rounded-xl h-[300px] overflow-y-auto border border-zinc-800 shadow-inner">
      {logs.map((log, i) => (
        <div key={i} className={`whitespace-pre-wrap leading-relaxed ${log.includes("[STEP]")?"text-cyan-400 font-bold":log.includes("[WARN]")?"text-yellow-400":log.includes("[ERROR]")?"text-red-400":log.includes("[DONE]")?"text-cyan-400 font-bold":log.includes("[MOD]")?"text-purple-400":log.includes("[INFO]")?"text-blue-400":log.startsWith("$")?"text-white font-bold":""}`}>{log}</div>
      ))}
      {!done&&<div className="inline-block w-2 h-4 bg-green-400 animate-pulse ml-1"/>}
    </div>
  );
};

function fileIcon(ext:string){const m:Record<string,string>={".java":"☕",".kt":"🟣",".smali":"🔩",".js":"🟨",".ts":"🟦",".xml":"📄",".json":"📋",".swift":"🦅",".c":"©️",".cpp":"➕",".cs":"🟪",".html":"🌐",".css":"🎨",".mq4":"📈",".mq5":"📊",".plist":"🍎",".txt":"📝",".pro":"📌",".properties":"⚙️",".gradle":"🔨"};return m[ext]||"📄";}
function lang(ext:string){const m:Record<string,string>={".java":"java",".kt":"kotlin",".smali":"smali",".js":"javascript",".ts":"typescript",".xml":"xml",".json":"json",".html":"html",".css":"css",".swift":"swift",".c":"c",".cpp":"cpp",".cs":"csharp",".mq4":"cpp",".mq5":"cpp",".md":"markdown",".yml":"yaml",".yaml":"yaml",".properties":"ini",".gradle":"groovy"};return m[ext]||"plaintext";}
function fmtB(b:number){if(b<1024)return b+" B";if(b<1048576)return(b/1024).toFixed(1)+" KB";return(b/1048576).toFixed(1)+" MB";}

let smaliRegistered=false;
function registerSmaliLanguage(monaco:any){
  if(smaliRegistered)return;smaliRegistered=true;
  monaco.languages.register({id:"smali"});
  monaco.languages.setMonarchTokensProvider("smali",{
    tokenizer:{
      root:[
        [/^\s*#.*$/,"comment"],
        [/\.(class|super|source|implements|field|method|end method|end field|annotation|end annotation|subannotation|end subannotation|enum|registers|locals|param|prologue|line|catch|catchall)\b/,"keyword"],
        [/\b(invoke-virtual|invoke-super|invoke-direct|invoke-static|invoke-interface|invoke-virtual\/range|invoke-static\/range|invoke-direct\/range|invoke-interface\/range)\b/,"keyword.invoke"],
        [/\b(iget|iget-wide|iget-object|iget-boolean|iget-byte|iget-char|iget-short|iput|iput-wide|iput-object|iput-boolean|iput-byte|iput-char|iput-short|sget|sget-wide|sget-object|sget-boolean|sput|sput-wide|sput-object|sput-boolean)\b/,"keyword.field"],
        [/\b(move|move-wide|move-object|move-result|move-result-wide|move-result-object|move-exception|return-void|return|return-wide|return-object|const|const\/4|const\/16|const\/high16|const-wide|const-wide\/16|const-wide\/32|const-wide\/high16|const-string|const-string\/jumbo|const-class)\b/,"keyword.move"],
        [/\b(if-eq|if-ne|if-lt|if-ge|if-gt|if-le|if-eqz|if-nez|if-ltz|if-gez|if-gtz|if-lez|goto|goto\/16|goto\/32|packed-switch|sparse-switch)\b/,"keyword.control"],
        [/\b(new-instance|new-array|check-cast|instance-of|array-length|fill-new-array|filled-new-array|throw|monitor-enter|monitor-exit)\b/,"keyword.object"],
        [/\b(add-int|sub-int|mul-int|div-int|rem-int|and-int|or-int|xor-int|shl-int|shr-int|ushr-int|neg-int|not-int|add-long|sub-long|mul-long|div-long|add-float|sub-float|mul-float|div-float|add-double|sub-double|mul-double|div-double|int-to-long|int-to-float|int-to-double|long-to-int|float-to-int|double-to-int|int-to-byte|int-to-char|int-to-short|nop|cmp-long|cmpl-float|cmpg-float|cmpl-double|cmpg-double)\b/,"keyword.math"],
        [/\b(aget|aget-wide|aget-object|aget-boolean|aget-byte|aget-char|aget-short|aput|aput-wide|aput-object|aput-boolean|aput-byte|aput-char|aput-short)\b/,"keyword.array"],
        [/\b[vp]\d+\b/,"variable.register"],
        [/L[\w\/$]+;/,"type.class"],
        [/"[^"]*"/,"string"],
        [/->[\w<>]+/,"entity.method"],
        [/:\w+/,"tag.label"],
        [/0x[0-9a-fA-F]+\b/,"number.hex"],
        [/\b-?\d+\b/,"number"],
      ]
    }
  });
  monaco.editor.defineTheme("smali-dark",{
    base:"vs-dark",inherit:true,
    rules:[
      {token:"comment",foreground:"6A9955",fontStyle:"italic"},
      {token:"keyword",foreground:"C586C0",fontStyle:"bold"},
      {token:"keyword.invoke",foreground:"DCDCAA"},
      {token:"keyword.field",foreground:"9CDCFE"},
      {token:"keyword.move",foreground:"569CD6"},
      {token:"keyword.control",foreground:"D16969",fontStyle:"bold"},
      {token:"keyword.object",foreground:"4EC9B0"},
      {token:"keyword.math",foreground:"B5CEA8"},
      {token:"keyword.array",foreground:"CE9178"},
      {token:"variable.register",foreground:"F5C2E7",fontStyle:"bold"},
      {token:"type.class",foreground:"A6E3A1"},
      {token:"string",foreground:"CE9178"},
      {token:"entity.method",foreground:"74C7EC"},
      {token:"tag.label",foreground:"FFE66D"},
      {token:"number.hex",foreground:"B5CEA8"},
      {token:"number",foreground:"B5CEA8"},
    ],
    colors:{}
  });
}

async function fetchRE(url:string,opts:RequestInit={},timeoutMs=300000):Promise<Response>{
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),timeoutMs);
  try{
    const r=await fetch(url,{...opts,credentials:"include",signal:ctrl.signal});
    return r;
  }catch(e:any){
    if(e.name==="AbortError") throw new Error("انتهت المهلة — الملف كبير أو الاتصال بطيء. جرّب إيقاف VPN أو استخدم ملف أصغر.");
    if(!navigator.onLine) throw new Error("لا يوجد اتصال بالإنترنت");
    throw new Error(e.message || "خطأ في الاتصال بالخادم");
  }finally{clearTimeout(timer);}
}

// ═══ Tree Node ═══
function treeMatch(node:FileTreeNode,f:string):boolean{
  if(!f)return true;
  const q=f.toLowerCase();
  if(node.name.toLowerCase().includes(q))return true;
  if(node.type==="folder"&&node.children)return node.children.some(c=>treeMatch(c,q));
  return false;
}
function TNode({node,onSelect,sel,mods,filter="",d=0}:{node:FileTreeNode;onSelect:(n:FileTreeNode)=>void;sel:string;mods?:Set<string>;filter?:string;d?:number}){
  if(!treeMatch(node,filter))return null;
  const ai=node.name==="ai-decompile";
  const forceOpen=filter.length>0;
  const[open,setOpen]=useState(d<2||ai);
  const isOpen=forceOpen||open;
  if(node.type==="folder") return(<div>
    <button onClick={()=>!forceOpen&&setOpen(e=>!e)} className={`flex items-center gap-1.5 w-full text-left px-2 py-1 rounded text-sm ${ai?"hover:bg-primary/10 text-primary/80":"hover:bg-white/5"}`} style={{paddingLeft:`${8+d*14}px`}}>
      {isOpen?<ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0"/>:<ChevronRight className="w-3.5 h-3.5 text-muted-foreground shrink-0"/>}
      {ai?<Sparkles className="w-3.5 h-3.5 text-primary shrink-0"/>:<FolderOpen className="w-3.5 h-3.5 text-amber-400/80 shrink-0"/>}
      <span className={ai?"text-primary font-medium truncate":"text-muted-foreground truncate"}>{node.name}</span>
    </button>
    {isOpen&&node.children?.map((c,i)=><TNode key={i} node={c} onSelect={onSelect} sel={sel} mods={mods} filter={filter} d={d+1}/>)}
  </div>);
  const ext="."+( node.name.split(".").pop()||"");
  const q=filter.toLowerCase();
  const hi=filter&&node.name.toLowerCase().includes(q);
  return(<button onClick={()=>onSelect(node)} className={`flex items-center gap-1.5 w-full text-left px-2 py-1 rounded text-xs ${node.path===sel?"bg-primary/20 text-primary":hi?"bg-emerald-500/10 text-emerald-300":"hover:bg-white/5 text-muted-foreground hover:text-foreground"}`} style={{paddingLeft:`${8+d*14}px`}}>
    <span className="shrink-0 w-4 text-center text-xs">{fileIcon(ext)}</span>
    <span className="truncate">{node.name}</span>
    {mods?.has(node.path)&&<Dot className="w-4 h-4 text-yellow-400 shrink-0 ml-auto"/>}
  </button>);
}

// ═══ Vuln Panel ═══
const SC:Record<string,string>={critical:"text-red-400 bg-red-500/10 border-red-500/30",high:"text-orange-400 bg-orange-500/10 border-orange-500/30",medium:"text-yellow-400 bg-yellow-500/10 border-yellow-500/30",low:"text-blue-400 bg-blue-500/10 border-blue-500/30",info:"text-muted-foreground bg-muted/20 border-border"};
const SL:Record<string,string>={critical:"حرج",high:"عالي",medium:"متوسط",low:"منخفض",info:"معلومة"};
function VPanel({findings}:{findings:VulnerabilityFinding[]}){
  const[exp,setExp]=useState<number|null>(null);
  const ct=findings.reduce((a,f)=>{a[f.severity]=(a[f.severity]||0)+1;return a;},{} as Record<string,number>);
  return(<div className={`bg-card/70 backdrop-blur-sm border rounded-xl p-3 space-y-2 ${ct.critical?"border-red-500/40":ct.high?"border-orange-500/30":"border-border"}`}>
    <div className="flex items-center gap-2"><Shield className={`w-4 h-4 ${ct.critical?"text-red-400":"text-muted-foreground"}`}/><span className="text-sm font-semibold">ثغرات</span><span className="mr-auto text-xs text-muted-foreground">{findings.length}</span></div>
    <div className="flex gap-1.5 flex-wrap">{(["critical","high","medium","low","info"] as const).map(s=>ct[s]?<span key={s} className={`text-[10px] px-2 py-0.5 rounded-full border ${SC[s]}`}>{SL[s]} ×{ct[s]}</span>:null)}</div>
    <div className="space-y-1 max-h-64 overflow-y-auto">{findings.map((f,i)=><div key={i} className={`border rounded-lg overflow-hidden ${SC[f.severity]}`}>
      <button className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-left" onClick={()=>setExp(exp===i?null:i)}><AlertTriangle className="w-3 h-3 shrink-0"/><span className="font-medium truncate flex-1">{f.title}</span><span className="text-[9px] opacity-60">{f.category}</span></button>
      {exp===i&&<div className="px-2.5 pb-2 text-[11px] space-y-1 border-t border-current/10"><p className="text-foreground/80 pt-1">{f.description}</p>{f.evidence.length>0&&<div className="font-mono bg-black/20 rounded p-1.5 max-h-24 overflow-y-auto">{f.evidence.map((e,j)=><div key={j} className="truncate opacity-80">{e}</div>)}</div>}</div>}
    </div>)}</div>
  </div>);
}

// ══════════════════════════════════════════════════════════════
// PROGRESS STEPS — shown during decompile
// ══════════════════════════════════════════════════════════════
const DECOMP_STEPS=["قراءة الملف","فك الضغط","تحليل البنية","تفكيك الكود","فحص أمني"];

function ProgressSteps({step}:{step:number}){
  const pct=Math.round((step/4)*100);
  return(
    <div className="bg-card/70 backdrop-blur-sm border border-emerald-500/30 rounded-2xl p-4 space-y-4 animate-in fade-in duration-300">
      {/* Header */}
      <div className="flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-emerald-400"/>
        <span className="text-sm font-semibold text-emerald-300">جاري التفكيك...</span>
        <span className="mr-auto text-xs text-muted-foreground font-mono">{pct}%</span>
      </div>
      {/* Progress bar */}
      <div className="h-1.5 bg-muted/40 rounded-full overflow-hidden">
        <div
          className="h-full bg-gradient-to-r from-emerald-500 to-cyan-400 rounded-full transition-all duration-700 ease-out"
          style={{width:`${pct}%`}}
        />
      </div>
      {/* Step circles */}
      <div className="flex items-start justify-between gap-1">
        {DECOMP_STEPS.map((label,i)=>{
          const done=i<step;
          const active=i===step;
          return(
            <div key={i} className="flex flex-col items-center gap-1.5 flex-1">
              <div className={`w-7 h-7 rounded-full flex items-center justify-center border-2 transition-all duration-500 text-[10px] font-bold
                ${done?"bg-emerald-500 border-emerald-500 text-white scale-105"
                :active?"bg-emerald-500/20 border-emerald-400 text-emerald-300 animate-pulse"
                :"bg-muted/30 border-border text-muted-foreground"}`}>
                {done?<CheckCircle2 className="w-3.5 h-3.5"/>:i+1}
              </div>
              <span className={`text-[9px] text-center leading-tight transition-colors duration-300
                ${done?"text-emerald-400":active?"text-emerald-300 font-semibold":"text-muted-foreground/60"}`}>
                {label}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// THREAT GAUGE — SVG circular gauge for vulnerability score
// ══════════════════════════════════════════════════════════════
function ThreatGauge({vulns}:{vulns:VulnerabilityFinding[]|undefined}){
  const score=useMemo(()=>{
    if(!vulns||vulns.length===0)return 0;
    const raw=vulns.reduce((acc,v)=>{
      const w={critical:25,high:15,medium:8,low:3,info:1}[v.severity]||0;
      return acc+w;
    },0);
    return Math.min(100,raw);
  },[vulns]);

  const R=54;const C=2*Math.PI*R;
  const filled=C*(score/100);
  const color=score>=80?"#ef4444":score>=60?"#f97316":score>=30?"#eab308":"#22c55e";
  const label=score>=80?"خطر عالٍ":score>=60?"متوسط":score>=30?"منخفض":"آمن";
  const ct=vulns?.reduce((a,v)=>{a[v.severity]=(a[v.severity]||0)+1;return a;},{} as Record<string,number>)||{};

  return(
    <div className="bg-card/70 backdrop-blur-sm border border-border rounded-2xl p-4 flex flex-col items-center gap-3 animate-in fade-in duration-300">
      <div className="text-sm font-semibold flex items-center gap-2"><Activity className="w-4 h-4 text-red-400"/>مستوى التهديد</div>
      {/* SVG Gauge */}
      <div className="relative">
        <svg width="140" height="140" viewBox="0 0 140 140">
          {/* Background track */}
          <circle cx="70" cy="70" r={R} fill="none" stroke="currentColor" strokeWidth="10" className="text-muted/30"
            strokeDasharray={C} strokeDashoffset="0" transform="rotate(-90 70 70)"/>
          {/* Score arc */}
          <circle cx="70" cy="70" r={R} fill="none" stroke={color} strokeWidth="10" strokeLinecap="round"
            strokeDasharray={C} strokeDashoffset={C-filled} transform="rotate(-90 70 70)"
            style={{transition:"stroke-dashoffset 1s ease-out, stroke 0.5s"}}/>
        </svg>
        {/* Center text */}
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-3xl font-bold" style={{color}}>{score}</span>
          <span className="text-[10px] text-muted-foreground">/100</span>
        </div>
      </div>
      {/* Label badge */}
      <span className="text-xs font-bold px-3 py-1 rounded-full border" style={{color,borderColor:color+"40",backgroundColor:color+"15"}}>{label}</span>
      {/* Breakdown */}
      {vulns&&vulns.length>0&&<div className="w-full grid grid-cols-5 gap-1 text-center">
        {(["critical","high","medium","low","info"] as const).map(s=>{
          const clr={critical:"#ef4444",high:"#f97316",medium:"#eab308",low:"#22c55e",info:"#6b7280"}[s];
          const lbl={critical:"حرج",high:"عالٍ",medium:"متوسط",low:"منخفض",info:"معلومة"}[s];
          return(<div key={s} className="bg-muted/20 rounded-lg py-1.5">
            <div className="text-base font-bold" style={{color:clr}}>{ct[s]||0}</div>
            <div className="text-[9px] text-muted-foreground">{lbl}</div>
          </div>);
        })}
      </div>}
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// VULN CHART — horizontal bar chart for severity distribution
// ══════════════════════════════════════════════════════════════
function VulnChart({vulns}:{vulns:VulnerabilityFinding[]|undefined}){
  const rows=useMemo(()=>{
    if(!vulns||vulns.length===0)return[];
    const ct=vulns.reduce((a,v)=>{a[v.severity]=(a[v.severity]||0)+1;return a;},{} as Record<string,number>);
    const max=Math.max(...Object.values(ct),1);
    return([
      {key:"critical",label:"حرج",color:"#ef4444",bg:"bg-red-500"},
      {key:"high",    label:"عالٍ", color:"#f97316",bg:"bg-orange-500"},
      {key:"medium",  label:"متوسط",color:"#eab308",bg:"bg-yellow-500"},
      {key:"low",     label:"منخفض",color:"#22c55e",bg:"bg-green-500"},
      {key:"info",    label:"معلومة",color:"#6b7280",bg:"bg-gray-500"},
    ].filter(r=>ct[r.key]>0).map(r=>({...r,count:ct[r.key]||0,pct:Math.round((ct[r.key]||0)/max*100)})));
  },[vulns]);

  if(!rows.length)return null;
  return(
    <div className="bg-card/70 backdrop-blur-sm border border-border rounded-2xl p-4 space-y-3 animate-in fade-in duration-300">
      <div className="text-sm font-semibold flex items-center gap-2"><BarChart3 className="w-4 h-4 text-violet-400"/>توزيع الثغرات</div>
      <div className="space-y-2">
        {rows.map(r=>(
          <div key={r.key} className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground w-12 text-right shrink-0">{r.label}</span>
            <div className="flex-1 h-5 bg-muted/30 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full ${r.bg} transition-all duration-700 ease-out flex items-center justify-end pr-1.5`}
                style={{width:`${r.pct}%`}}
              >
                {r.pct>20&&<span className="text-[10px] font-bold text-white">{r.count}</span>}
              </div>
            </div>
            {r.pct<=20&&<span className="text-[10px] font-bold shrink-0" style={{color:r.color}}>{r.count}</span>}
          </div>
        ))}
      </div>
      <div className="text-[10px] text-muted-foreground text-center">إجمالي: {vulns?.length} ثغرة</div>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════
// BINARY HEX VIEWER — reads REAL binary data from decompiled files
// ══════════════════════════════════════════════════════════════
function BinaryHexViewer({file,sessionId}:{file:{name:string;size:number;extension:string;path?:string};sessionId?:string}){
  const[rows,setRows]=useState<{offset:string;bytes:string[];ascii:string}[]>([]);
  const[loading,setLoading]=useState(false);
  const[hexOffset,setHexOffset]=useState(0);
  const[totalSize,setTotalSize]=useState(file.size);
  const CHUNK=512;

  useEffect(()=>{
    if(!sessionId||!file.path){return;}
    setLoading(true);
    fetchRE("/api/reverse/hex-dump",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId,filePath:file.path,offset:hexOffset,length:CHUNK})})
      .then(r=>r.json()).then(d=>{
        if(d.rows){setRows(d.rows);setTotalSize(d.totalSize);}
      }).catch(()=>{}).finally(()=>setLoading(false));
  },[sessionId,file.path,hexOffset]);

  const EXT_SIGS:Record<string,string>={exe:"4D5A",dll:"4D5A",msi:"D0CF11E0",apk:"504B03",ipa:"504B03",so:"7F454C46",dex:"6465780A",jar:"504B03",wasm:"0061736D"};
  const sig=EXT_SIGS[file.extension.toLowerCase()]||"";
  const maxOffset=Math.max(0,totalSize-CHUNK);

  return(
    <div className="h-full flex flex-col bg-[#0d1117] font-mono text-[11px] overflow-hidden">
      <div className="flex items-center gap-3 px-4 py-2.5 border-b border-white/5 bg-white/3 shrink-0">
        <span className="px-2 py-0.5 bg-orange-500/20 border border-orange-500/30 text-orange-300 rounded text-[10px] font-bold">HEX</span>
        <span className="text-muted-foreground/70 truncate">{file.name}</span>
        <span className="mr-auto text-muted-foreground/40">{fmtB(totalSize)}</span>
        {sig&&<span className="text-[9px] text-cyan-400/60 font-mono">{sig}</span>}
        {loading&&<Loader2 className="w-3 h-3 animate-spin text-cyan-400"/>}
      </div>
      <div className="flex items-center gap-2 px-4 py-1 border-b border-white/5 shrink-0">
        <button onClick={()=>setHexOffset(0)} disabled={hexOffset===0} className="px-2 py-0.5 text-[9px] rounded bg-white/5 hover:bg-white/10 disabled:opacity-30 text-cyan-300">البداية</button>
        <button onClick={()=>setHexOffset(Math.max(0,hexOffset-CHUNK))} disabled={hexOffset===0} className="px-2 py-0.5 text-[9px] rounded bg-white/5 hover:bg-white/10 disabled:opacity-30 text-cyan-300">السابق</button>
        <span className="text-[9px] text-muted-foreground/50 flex-1 text-center">0x{hexOffset.toString(16).toUpperCase()} — 0x{Math.min(hexOffset+CHUNK,totalSize).toString(16).toUpperCase()} / 0x{totalSize.toString(16).toUpperCase()}</span>
        <button onClick={()=>setHexOffset(Math.min(maxOffset,hexOffset+CHUNK))} disabled={hexOffset>=maxOffset} className="px-2 py-0.5 text-[9px] rounded bg-white/5 hover:bg-white/10 disabled:opacity-30 text-cyan-300">التالي</button>
        <button onClick={()=>setHexOffset(maxOffset)} disabled={hexOffset>=maxOffset} className="px-2 py-0.5 text-[9px] rounded bg-white/5 hover:bg-white/10 disabled:opacity-30 text-cyan-300">النهاية</button>
      </div>
      <div className="flex items-center gap-4 px-4 py-1 border-b border-white/5 text-[10px] text-muted-foreground/30 shrink-0 select-none">
        <span className="w-20">Offset</span>
        <span className="flex-1">00 01 02 03 04 05 06 07  08 09 0A 0B 0C 0D 0E 0F</span>
        <span className="w-20 text-right">ASCII</span>
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-2 space-y-0.5">
        {rows.length===0&&!loading&&<div className="text-muted-foreground/40 text-xs py-4 text-center">{sessionId?"اختر ملفاً لعرض البيانات الثنائية":"افتح جلسة تحرير أولاً"}</div>}
        {rows.map((r,i)=>(
          <div key={i} className="flex items-center gap-4 hover:bg-white/3 rounded px-1 -mx-1 transition-colors group">
            <span className="w-20 text-cyan-500/50 shrink-0">{r.offset}</span>
            <span className="flex-1 text-emerald-300/70 tracking-wider">
              {r.bytes.slice(0,8).join(" ")}
              <span className="mx-2 text-white/10">│</span>
              {r.bytes.slice(8).join(" ")}
            </span>
            <span className="w-20 text-right text-orange-300/40 tracking-wider">{r.ascii}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ═══ Helper: Build exposed secrets text report ═══
function buildExposedSecretsText(result: any): string {
  const lines: string[] = [];
  lines.push("══════════════════════════════════════════════════════════════");
  lines.push("   HAYO AI — تقرير الأسرار والمفاتيح المكشوفة (بدون تشفير)");
  lines.push("══════════════════════════════════════════════════════════════");
  lines.push(`الموقع: ${result.targetUrl}`);
  lines.push(`التاريخ: ${new Date(result.generatedAt).toLocaleString("ar-EG")}`);
  lines.push(`درجة الخطورة: ${result.summary?.riskScore}/100`);
  lines.push("");

  if (result.exposedSecrets?.secrets?.length > 0) {
    lines.push("━━━ المفاتيح والأسرار المكتشفة ━━━");
    for (const s of result.exposedSecrets.secrets) {
      lines.push(`  النوع: ${s.type}`);
      lines.push(`  القيمة: ${s.value}`);
      lines.push(`  المصدر: ${s.source}`);
      lines.push("");
    }
  } else if (result.summary?.extractedKeys?.length > 0) {
    lines.push("━━━ المفاتيح والأسرار المكتشفة ━━━");
    for (const s of result.summary.extractedKeys) {
      if (typeof s === "string") { lines.push(`  ${s}`); }
      else { lines.push(`  النوع: ${s.type}`); lines.push(`  القيمة: ${s.value}`); lines.push(`  المصدر: ${s.source}`); }
      lines.push("");
    }
  }

  if (result.exposedSecrets?.firebase && Object.values(result.exposedSecrets.firebase).some(Boolean)) {
    lines.push("━━━ إعدادات Firebase المكشوفة ━━━");
    for (const [k, v] of Object.entries(result.exposedSecrets.firebase)) {
      if (v) lines.push(`  ${k}: ${v}`);
    }
    lines.push("");
  }

  if (result.exposedSecrets?.webhooks) {
    const wh = result.exposedSecrets.webhooks;
    if (wh.telegram?.length > 0 || wh.slack?.length > 0 || wh.discord?.length > 0) {
      lines.push("━━━ Webhooks والتوكنات ━━━");
      for (const t of wh.telegram || []) lines.push(`  Telegram Bot: ${t}`);
      for (const s of wh.slack || []) lines.push(`  Slack Webhook: ${s}`);
      for (const d of wh.discord || []) lines.push(`  Discord Webhook: ${d}`);
      lines.push("");
    }
  }

  if (result.exposedSecrets?.aws?.length > 0) {
    lines.push("━━━ موارد AWS المكشوفة ━━━");
    for (const f of result.exposedSecrets.aws) {
      lines.push(`  [${f.severity}] ${f.category}: ${f.value}`);
      lines.push(`  ${f.detail}`);
      lines.push("");
    }
  }

  lines.push("══════════════════════════════════════════════════════════════");
  lines.push("  تم إنشاء هذا التقرير بواسطة HAYO AI — Cipher-7 Engine");
  lines.push("══════════════════════════════════════════════════════════════");
  return lines.join("\n");
}

// ═══ Helper: Fallback developer message (when backend doesn't provide one) ═══
function buildDeveloperMessageFallback(result: any): string {
  const lines: string[] = [];
  lines.push("╔══════════════════════════════════════════════════════════════╗");
  lines.push("║   تنبيه أمني عاجل — رسالة إلى مطوّر/مبرمج الموقع          ║");
  lines.push("╚══════════════════════════════════════════════════════════════╝");
  lines.push("");
  lines.push(`الموقع: ${result.targetUrl}`);
  lines.push(`درجة الخطورة: ${result.summary?.riskScore}/100`);
  lines.push("");

  const secrets = result.exposedSecrets?.secrets || result.summary?.extractedKeys || [];
  if (secrets.length > 0) {
    lines.push("━━━ الأسرار المكتشفة في كود موقعك ━━━");
    for (const s of secrets) {
      if (typeof s === "string") lines.push(`  ${s}`);
      else lines.push(`  [${s.type}] ${s.value}`);
    }
    lines.push("");
    lines.push("━━━ ماذا يمكن للمخترقين فعله بهذه الأسرار ━━━");
    lines.push("  - الوصول إلى قواعد البيانات وسرقة بيانات المستخدمين");
    lines.push("  - التحكم في البنية التحتية السحابية");
    lines.push("  - انتحال هوية المستخدمين والإدارة");
    lines.push("  - إرسال رسائل من حساباتك");
    lines.push("  - تعديل أو حذف البيانات");
    lines.push("");
    lines.push("━━━ الإجراءات المطلوبة فوراً ━━━");
    lines.push("  1. احذف جميع الأسرار من كود الموقع فوراً");
    lines.push("  2. استخدم متغيرات البيئة (environment variables)");
    lines.push("  3. قم بتدوير (rotate) جميع المفاتيح المكشوفة");
    lines.push("  4. أضف ترويسات أمنية للموقع");
    lines.push("  5. استخدم أدوات فحص الأسرار في CI/CD pipeline");
  } else {
    lines.push("لم يتم اكتشاف أسرار مكشوفة في كود الموقع.");
  }

  lines.push("");
  lines.push("— تم إنشاء هذا التقرير بواسطة HAYO AI — Cipher-7 Engine");
  return lines.join("\n");
}

// ══════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ══════════════════════════════════════════════════════════════
export default function ReverseEngineer(){
  const { t }=useTranslation();
  // Reverse Engineering is a premium engineering suite — available only to
  // Professional and Business plan subscribers (owner always has access).
  const { data:sub }=trpc.usage.subscription.useQuery();
  const planName=sub?.plan?.name;
  const planResolved=sub!==undefined;
  const planAllowed=planName==="pro"||planName==="business"||planName==="owner";
  const fRef=useRef<HTMLInputElement>(null);
  const efRef=useRef<HTMLInputElement>(null);
  const cfRef=useRef<HTMLInputElement>(null);
  const editBufRef=useRef<File|null>(null);
  type Tab="analyze"|"clone"|"edit"|"intel"|"forensics"|"cloudpen"|"strix"|"report";
  const[tab,setTab]=useState<Tab>("analyze");

  // Disclaimer
  const[disc,setDisc]=useState(()=>!localStorage.getItem("re_v4"));
  const acceptDisc=()=>{localStorage.setItem("re_v4","1");setDisc(false);};

  // ══ Strix bridge: let other tabs hand a target (+context) to the Strix tab ══
  const[strixPrefill,setStrixPrefill]=useState<StrixPrefill|null>(null);
  const[strixFindings,setStrixFindings]=useState<StrixFinding[]>([]);
  const sendToStrix=(p:StrixPrefill)=>{ setStrixPrefill(p); setTab("strix"); toast.success("أُرسل الهدف إلى Strix"); };
  function sendIntelToStrix(){
    const urls=[...new Set([...(intel?.urls||[]),...((advScan?.net?.endpoints as string[])||[])])].filter(u=>/^https?:\/\//i.test(u));
    const secrets=(intel?.secrets||[]).filter(Boolean);
    let origin=""; for(const u of urls){ try{ origin=new URL(u).origin; break; }catch{} }
    const endpointsTxt=urls.join("\n");
    const files=endpointsTxt?[{name:"discovered-endpoints.txt",dataB64:b64utf8(endpointsTxt),size:endpointsTxt.length}]:undefined;
    const instr=[
      "Target discovered by reverse-engineering an application on the HAYO platform.",
      urls.length?`Focus on these ${urls.length} discovered endpoints (full list in discovered-endpoints.txt in the workspace).`:"",
      secrets.length?`Possible secrets/credentials extracted from the app — verify whether any are live, do not assume: ${secrets.slice(0,20).join(" | ")}`:"",
      "Look for authentication/authorization flaws, IDOR/BOLA, injection, and misconfigurations.",
    ].filter(Boolean).join("\n");
    if(!origin&&!urls.length){ toast.error("لا توجد روابط مكتشفة بعد — شغّل فحص الاستخبارات أولاً"); return; }
    sendToStrix({ target:origin||urls[0]||"", targetType:"url", instruction:instr, files });
  }
  const[srcExporting,setSrcExporting]=useState(false);
  async function sendSourceToStrix(){
    if(!iSess){ toast.error("فكّك ملفاً أولاً"); return; }
    setSrcExporting(true);
    try{
      const r=await fetch("/api/reverse/export-bundle",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess})});
      const d=await r.json();
      if(!r.ok||!d.files?.length){ toast.error(d.error||"تعذّر تصدير كود الجلسة"); return; }
      const instr=[
        "Source-code security review of a decompiled application from the HAYO platform.",
        `The decompiled source tree (${d.fileCount} files${d.truncated?", truncated":""}) is in the workspace.`,
        "Review for hardcoded secrets, insecure crypto, injection sinks, auth/authorization flaws, SSRF, and unsafe data handling. Reference exact file paths.",
      ].join("\n");
      sendToStrix({ target:"مراجعة الكود المصدري", targetType:"path", instruction:instr, sourceFiles:d.files });
    }catch(e:any){ toast.error(e?.message||"فشل الاتصال"); }
    finally{ setSrcExporting(false); }
  }
  // Stage 4 — orchestrate the whole chain: (intel if needed) → pick dynamic surface
  // or source → hand to Strix and auto-start.
  const[fullAuto,setFullAuto]=useState(false);
  async function runFullAuto(){
    if(!iSess){ toast.error("فكّك ملفاً أولاً (قسم التحليل)"); return; }
    setFullAuto(true);
    try{
      let it:IntelReport|null=intel;
      if(!it){
        const r=await fetch("/api/reverse/intelligence-report",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess})});
        const d=await r.json(); if(r.ok){ it=d; setIntel(d); }
      }
      const urls=[...new Set([...((it?.urls)||[]),...((advScan?.net?.endpoints as string[])||[])])].filter((u:string)=>/^https?:\/\//i.test(u));
      const secrets=((it?.secrets)||[]).filter(Boolean);
      let origin=""; for(const u of urls){ try{ origin=new URL(u).origin; break; }catch{} }
      if(origin||urls.length){
        const endpointsTxt=urls.join("\n");
        const files=endpointsTxt?[{name:"discovered-endpoints.txt",dataB64:b64utf8(endpointsTxt),size:endpointsTxt.length}]:undefined;
        const instr=[
          "Automated end-to-end test — target discovered by reverse-engineering an app on the HAYO platform.",
          urls.length?"Discovered endpoints are listed in discovered-endpoints.txt in the workspace.":"",
          secrets.length?`Candidate secrets/credentials (verify, do not assume live): ${secrets.slice(0,20).join(" | ")}`:"",
          "Find authentication/authorization flaws, IDOR/BOLA, injection, and misconfigurations.",
        ].filter(Boolean).join("\n");
        sendToStrix({ target:origin||urls[0], targetType:"url", instruction:instr, files, autostart:true });
        toast.success("فحص آلي: بدء فحص الواجهة الخلفية المكتشفة");
      } else {
        const r=await fetch("/api/reverse/export-bundle",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess})});
        const d=await r.json();
        if(!r.ok||!d.files?.length){ toast.error(d.error||"لا سطح هجوم ولا كود للتصدير"); return; }
        const instr="Automated source-code security review of a decompiled app (no live backend discovered). Review the source tree in the workspace for hardcoded secrets, insecure crypto, injection sinks, and auth/authorization flaws.";
        sendToStrix({ target:"مراجعة الكود المصدري", targetType:"path", instruction:instr, sourceFiles:d.files, autostart:true });
        toast.success("فحص آلي: بدء مراجعة الكود المصدري");
      }
    }catch(e:any){ toast.error(e?.message||"فشل الفحص الآلي"); }
    finally{ setFullAuto(false); }
  }

  // ══ TAB 1: ANALYZE ══
  const[aFile,setAFile]=useState<File|null>(null);
  // Binary header / certificate info (parse-dex / parse-pe / certificate endpoints)
  const[binInfo,setBinInfo]=useState<{title:string;data:Record<string,any>}|null>(null);
  const[binLoading,setBinLoading]=useState(false);
  // Native library (.so) analysis (native-analyze endpoint → readelf/nm/strings)
  const[nativeInfo,setNativeInfo]=useState<any>(null);
  const[nativeLoading,setNativeLoading]=useState(false);
  const[nativeOpen,setNativeOpen]=useState(false);
  const[drag,setDrag]=useState(false);
  const[decomp,setDecomp]=useState(false);
  const[res,setRes]=useState<DecompileResult|null>(null);
  const[selNode,setSelNode]=useState<FileTreeNode|null>(null);
  const[selContent,setSelContent]=useState("");
  const[selBinary,setSelBinary]=useState<DecompiledFile|null>(null);
  const[analyzing,setAnalyzing]=useState(false);
  const[aiText,setAiText]=useState("");
  const[showAi,setShowAi]=useState(false);
  const[aiVulns,setAiVulns]=useState<any[]|null>(null);
  const[dlId,setDlId]=useState("");
  const[aSessId,setASessId]=useState("");
  const[liveStream,setLiveStream]=useState<{sseUrl:string}|null>(null);

  // ══ TAB 2: CLONE ══
  const[cFile,setCFile]=useState<File|null>(null);
  const[cloning,setCloning]=useState(false);
  const[cloneLive,setCloneLive]=useState<{sseUrl:string}|null>(null);
  const[cOpts,setCOpts]=useState({removeAds:true,unlockPremium:true,removeTracking:false,removeLicenseCheck:true,bypassLogin:true,neutralizeTamper:true,injectFrida:false,extractSecrets:true,changeAppName:"",changePackageName:"",customInstructions:""});
  const[cResult,setCResult]=useState<{modifications:string[];patchedFiles?:number;signed?:boolean;signatureVerified?:boolean;zipIntegrity?:boolean;downloadUrl?:string;installCommand?:string;success?:boolean;secrets?:any[];secretsFound?:number;pythonAuditorUsed?:boolean;auditReport?:any;telegramSent?:boolean}|null>(null);

  // ══ TAB 3: EDIT ══
  const[eFile,setEFile]=useState<File|null>(null);
  const[eDecomp,setEDecomp]=useState(false);
  const[eSess,setESess]=useState<EditSession|null>(null);
  const[eNode,setENode]=useState<FileTreeNode|null>(null);
  const[eContent,setEContent]=useState("");
  const[eOrig,setEOrig]=useState("");
  const[eMods,setEMods]=useState<Set<string>>(new Set());
  const[saving,setSaving]=useState(false);
  const[eCache,setECache]=useState<Map<string,string>>(new Map());
  const[eType,setEType]=useState("apk");
  // Smart modify
  const[smartInst,setSmartInst]=useState("");
  const[smarting,setSmarting]=useState(false);
  const[smartRes,setSmartRes]=useState<SmartModifyResult|null>(null);
  // Search
  const[sq,setSq]=useState("");
  const[searching,setSearching]=useState(false);
  const[sResults,setSResults]=useState<any[]>([]);
  // Per-file modify
  const[aiInst,setAiInst]=useState("");
  const[modifying,setModifying]=useState(false);
  const[pending,setPending]=useState<{modifiedCode:string;explanation:string}|null>(null);
  // Build
  const[building,setBuilding]=useState(false);
  const[sessMins,setSessMins]=useState(240);
  const[buildReport,setBuildReport]=useState<{steps:{name:string;status:string;detail:string;durationMs:number}[];verification?:any}|null>(null);
  const[patching,setPatching]=useState(false);
  const[patchResult,setPatchResult]=useState<{modifications:string[];filesModified:number}|null>(null);
  // Undo/Redo
  const[editHistory,setEditHistory]=useState<{content:string;path:string;desc:string}[]>([]);
  const[histIdx,setHistIdx]=useState(-1);
  const pushHistory=(content:string,filePath:string,desc:string)=>{const h=editHistory.slice(0,histIdx+1);h.push({content,path:filePath,desc});setEditHistory(h);setHistIdx(h.length-1);};
  const undoEdit=()=>{if(histIdx>0){const prev=editHistory[histIdx-1];setEContent(prev.content);setHistIdx(histIdx-1);toast.info(`تراجع: ${editHistory[histIdx].desc}`);}};
  const redoEdit=()=>{if(histIdx<editHistory.length-1){const next=editHistory[histIdx+1];setEContent(next.content);setHistIdx(histIdx+1);toast.info(`إعادة: ${next.desc}`);}};

  // ══ TAB 4: INTEL ══
  const[intel,setIntel]=useState<IntelReport|null>(null);
  const[intelLoading,setIntelLoading]=useState(false);
  // Advanced scan — wires previously-unused backend analyzers (malware / obfuscation / network / permission-risk)
  const[advScan,setAdvScan]=useState<{malware?:any;obf?:any;net?:any;perm?:any}|null>(null);
  const[advLoading,setAdvLoading]=useState(false);
  const[irPat,setIrPat]=useState("");
  const[irRes,setIrRes]=useState<any[]>([]);
  const[irSearching,setIrSearching]=useState(false);
  const[irCat,setIrCat]=useState("");
  const[showKeys,setShowKeys]=useState(false);
  const[treeFilter,setTreeFilter]=useState("");
  // Global code search (searches file CONTENTS across the whole session, not just names)
  const[codeQuery,setCodeQuery]=useState("");
  const[codeRes,setCodeRes]=useState<any[]>([]);
  const[codeSearching,setCodeSearching]=useState(false);
  const[editTreeFilter,setEditTreeFilter]=useState("");
  const[intelTreeFilter,setIntelTreeFilter]=useState("");
  const[forensicsTreeFilter,setForensicsTreeFilter]=useState("");
  const[intelSelNode,setIntelSelNode]=useState<FileTreeNode|null>(null);
  const[intelSelContent,setIntelSelContent]=useState("");
  const[forensicsSelNode,setForensicsSelNode]=useState<FileTreeNode|null>(null);
  const[forensicsSelContent,setForensicsSelContent]=useState("");

  // ══ TAB 5: FORENSICS ══
  const[fDecoded,setFDecoded]=useState<any[]>([]);
  const[fDecodedLoading,setFDecodedLoading]=useState(false);
  const[fXref,setFXref]=useState<any>(null);
  const[fXrefLoading,setFXrefLoading]=useState(false);
  const[fXrefQuery,setFXrefQuery]=useState("");
  const[fHierarchy,setFHierarchy]=useState<any>(null);
  const[fHierarchyLoading,setFHierarchyLoading]=useState(false);
  const[fDataFlow,setFDataFlow]=useState<any>(null);
  const[fDataFlowLoading,setFDataFlowLoading]=useState(false);
  const[fMethodSearch,setFMethodSearch]=useState<any>(null);
  const[fMethodLoading,setFMethodLoading]=useState(false);
  const[fMethodQuery,setFMethodQuery]=useState("");
  const[fDiff,setFDiff]=useState<any>(null);
  const[fDiffLoading,setFDiffLoading]=useState(false);
  const fDiffRef1=useRef<HTMLInputElement>(null);
  const fDiffRef2=useRef<HTMLInputElement>(null);
  const[fDiffFile1,setFDiffFile1]=useState<File|null>(null);
  const[fDiffFile2,setFDiffFile2]=useState<File|null>(null);
  const[fReportLoading,setFReportLoading]=useState(false);
  const[fPanel,setFPanel]=useState<"decode"|"xref"|"hierarchy"|"dataflow"|"methods"|"diff"|"report">("decode");
  const[decompStep,setDecompStep]=useState(0);
  const[statsAnim,setStatsAnim]=useState(false);

  // ══ TAB 6: CLOUD PENTEST ══
  const[cpResult,setCpResult]=useState<any>(null);
  const[cpLoading,setCpLoading]=useState(false);
  const[cpExpanded,setCpExpanded]=useState<Set<number>>(new Set([1]));
  const[cpShowReport,setCpShowReport]=useState(false);
  const[cpFile,setCpFile]=useState<File|null>(null);
  // Cloud-pentest sub-mode: which target the tab is focused on (APK / Web / Wallet).
  // Previously all three tools rendered stacked in one long scroll.
  const[cpMode,setCpMode]=useState<"apk"|"web"|"wallet">("apk");
  const[cpActiveStep,setCpActiveStep]=useState(0);
  const[cpStepsRevealed,setCpStepsRevealed]=useState<number[]>([]);
  const cpFileRef=useRef<HTMLInputElement>(null);
  const[dfbResult,setDfbResult]=useState<any>(null);
  const[dfbLoading,setDfbLoading]=useState(false);
  // Full Auto Clone
  const[facLoading,setFacLoading]=useState(false);
  const[facResult,setFacResult]=useState<any>(null);
  const[facLogs,setFacLogs]=useState<string[]>([]);
  const[facActivePhase,setFacActivePhase]=useState(0);
  const[facOpts,setFacOpts]=useState({removeAds:true,unlockPremium:true,removeTracking:false,removeLicenseCheck:true,bypassLogin:true,neutralizeTamper:true,injectFrida:false,extractSecrets:true,changeAppName:"",changePackageName:"",customInstructions:""});
  const[facShowOpts,setFacShowOpts]=useState(false);
  // Sequential Pipeline
  const[seqRunning,setSeqRunning]=useState(false);
  const[seqPhase,setSeqPhase]=useState(0); // 0=idle, 1=firebase, 2=pentest, 3=clone
  const[seqLogs,setSeqLogs]=useState<string[]>([]);
  const[seqDone,setSeqDone]=useState(false);
  // Web Pentest
  const[wpUrl,setWpUrl]=useState("");
  const[wpLoading,setWpLoading]=useState(false);
  const[wpResult,setWpResult]=useState<any>(null);
  const[wpActiveStep,setWpActiveStep]=useState(0);
  const[wpStepsRevealed,setWpStepsRevealed]=useState<number[]>([]);
  const[wpExpanded,setWpExpanded]=useState<Set<number>>(new Set([1]));
  const[wpShowReport,setWpShowReport]=useState(false);
  const[wpShowDevMsg,setWpShowDevMsg]=useState(false);
  const[wpShowExposedSecrets,setWpShowExposedSecrets]=useState(false);
  const[wpShowPoE,setWpShowPoE]=useState(false);
  const[wpShowBackendExposures,setWpShowBackendExposures]=useState(false);
  const[wpShowBrowser,setWpShowBrowser]=useState(false);
  // Website Clone
  const[cloneLoading,setCloneLoading]=useState(false);
  const[cloneResult,setCloneResult]=useState<any>(null);
  const[cloneUrl,setCloneUrl]=useState("");
  // Headless Browser Analysis (Puppeteer)
  const[hbLoading,setHbLoading]=useState(false);
  const[hbResult,setHbResult]=useState<any>(null);
  const[hbActivePhase,setHbActivePhase]=useState(0);
  const[hbExpanded,setHbExpanded]=useState<Set<string>>(new Set(["network"]));
  // Wallet Pentest
  const[walAddr,setWalAddr]=useState("");
  const[walChain,setWalChain]=useState<string>("ETH");
  const[walLoading,setWalLoading]=useState(false);
  const[walResult,setWalResult]=useState<any>(null);
  const[walActiveStep,setWalActiveStep]=useState(0);
  const[walStepsRevealed,setWalStepsRevealed]=useState<number[]>([]);
  const[walExpanded,setWalExpanded]=useState<Set<number>>(new Set([1]));
  const[walShowReport,setWalShowReport]=useState(false);

  // Auto-run Intel when switching to intel tab with active session
  useEffect(()=>{
    if(tab==="intel"&&iSess&&!intel&&!intelLoading){
      doIntel();
    }
  },[tab]);

  // Auto-run Decode when switching to forensics tab with active session
  useEffect(()=>{
    if(tab==="forensics"&&iSess&&fDecoded.length===0&&!fDecodedLoading){
      doDecodeStrings();
    }
  },[tab]);

  // StatsAnim — triggers card entrance animation when result arrives
  useEffect(()=>{
    if(!res){setStatsAnim(false);return;}
    const t=setTimeout(()=>setStatsAnim(true),80);
    return()=>clearTimeout(t);
  },[res]);

  // DecompStep animation — increments every 1800ms while decomp is running
  useEffect(()=>{
    if(!decomp){setDecompStep(0);return;}
    setDecompStep(0);
    const iv=setInterval(()=>{
      setDecompStep(s=>s<4?s+1:4);
    },1800);
    return()=>clearInterval(iv);
  },[decomp]);

  // Session timer + keepAlive
  useEffect(()=>{
    if(!eSess)return;
    // Initial session check
    (async()=>{try{const r=await fetch(`/api/reverse/session/${eSess.sessionId}`,{credentials:"include"});const d=await r.json();if(d.exists){setSessMins(d.minutesLeft??240);if(d.modifiedPaths)setEMods(new Set(d.modifiedPaths));}}catch{}})();
    // Periodic check every 30s
    const iv=setInterval(async()=>{
      try{
        // Send keepAlive to extend session
        await fetch(`/api/reverse/session/${eSess.sessionId}/keepalive`,{method:"POST",credentials:"include"});
        const r=await fetch(`/api/reverse/session/${eSess.sessionId}`,{credentials:"include"});
        const d=await r.json();
        if(d.exists){setSessMins(d.minutesLeft??240);if(d.modifiedPaths)setEMods(new Set(d.modifiedPaths));}
        else{setESess(null);toast.error("انتهت الجلسة — يمكنك إعادة رفع الملف");}
      }catch{}
    },30000);
    return()=>clearInterval(iv);
  },[eSess]);

  // Ctrl+S
  useEffect(()=>{
    const h=(e:KeyboardEvent)=>{if((e.ctrlKey||e.metaKey)&&e.key==="s"&&tab==="edit"){e.preventDefault();doSave();}};
    window.addEventListener("keydown",h);return()=>window.removeEventListener("keydown",h);
  },[tab,eContent,eSess,eNode]);

  const valid=(f:File)=>{const e=f.name.split(".").pop()?.toLowerCase();if(!e||!ALL_FORMATS.includes(e as any)){toast.error(`صيغة غير مدعومة: .${e}`);return false;}return true;};

  const decompResultRef=useRef<any>(null);
  const decompResolveRef=useRef<(()=>void)|null>(null);
  const handleDecompResult=useCallback((d:any)=>{
    setRes(d);if(d.downloadId)setDlId(d.downloadId);
    if(d.totalFiles>0)toast.success(`✅ ${d.totalFiles} ملف`);
    decompResultRef.current=d;
  },[]);
  const handleDecompComplete=useCallback(()=>{
    if(decompResolveRef.current)decompResolveRef.current();
  },[]);

  // ═══ TAB 1 HANDLERS ═══
  const doDecompile=async()=>{
    if(!aFile)return;setDecomp(true);setRes(null);setAiText("");setSelNode(null);setSelContent("");setLiveStream(null);
    decompResultRef.current=null;
    const fd=new FormData();fd.append("file",aFile);
    try{
      const upR=await fetchRE("/api/reverse/upload",{method:"POST",body:fd});
      const upD=await upR.json();
      if(!upR.ok){toast.error(upD.error||"فشل رفع الملف");setDecomp(false);return;}
      const sseUrl=`/api/reverse/stream/decompile?uploadId=${upD.uploadId}`;
      setLiveStream({sseUrl});
      await new Promise<void>((resolve)=>{decompResolveRef.current=resolve;setTimeout(resolve,300000);});
      const fd2=new FormData();fd2.append("file",aFile);
      try{const r2=await fetchRE("/api/reverse/decompile-for-edit",{method:"POST",body:fd2});const d2=await r2.json();if(r2.ok&&d2.sessionId){setASessId(d2.sessionId);setESess(d2);setEType(d2.fileType||"apk");setEMods(new Set());setSessMins(240);toast.success("✅ الجلسة جاهزة");}else{toast.error(d2.error||"فشل إنشاء جلسة التحرير");}}catch(e:any){toast.error(e.message||"فشل إنشاء جلسة التحرير");}
    }catch(e:any){toast.error(e.message);}finally{setDecomp(false);}
  };
  const doSelNode=(n:FileTreeNode)=>{setSelNode(n);setAiText("");setShowAi(false);if(res){const f=res.files.find(f=>f.path===n.path);if(f?.isBinary){setSelBinary(f);setSelContent("");}else{setSelBinary(null);setSelContent(f?.content||"لا محتوى");}}};
  // Full-text search across every decompiled file (uses the session regex-search endpoint).
  const doCodeSearch=async()=>{
    if(!codeQuery.trim())return;
    if(!iSess){toast.error("فكّك ملفاً أولاً");return;}
    setCodeSearching(true);setCodeRes([]);
    try{const r=await fetch("/api/reverse/regex-search",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess,pattern:codeQuery.trim()})});const d=await r.json();if(!r.ok){toast.error(d.error||"فشل البحث");return;}setCodeRes(d.results||[]);if((d.results||[]).length===0)toast.info("لا نتائج");}catch(e:any){toast.error(e.message);}finally{setCodeSearching(false);}
  };
  const openCodeResult=(filePath:string)=>{
    const name=filePath.split("/").pop()||filePath;
    doSelNode({name,path:filePath,type:"file"} as FileTreeNode);
  };
  // Client-side unified report (Markdown) built from the current analysis result.
  const exportReport=()=>{
    if(!res)return;
    const L:string[]=[];
    L.push(`# تقرير الهندسة العكسية — ${aFile?.name||"ملف"}`);
    L.push(`\n_تم الإنشاء: ${new Date().toLocaleString("ar-EG")}_\n`);
    L.push(`## ملخص`);
    L.push(`- الصيغة: **${(res.formatLabel||res.fileType||"—").toUpperCase()}**`);
    L.push(`- عدد الملفات: **${res.totalFiles}**`);
    L.push(`- الحجم: **${fmtB(res.totalSize)}**`);
    if(res.metadata?.aiModelUsed)L.push(`- نموذج AI: ${res.metadata.aiModelUsed}`);
    const perms:string[]=res.manifest?.permissions||[];
    if(perms.length){
      L.push(`\n## الصلاحيات (${perms.length})`);
      const dang=perms.filter(p=>DANGER_PERMS.has(p));
      if(dang.length)L.push(`\n**خطيرة (${dang.length}):**\n${dang.map(p=>`- ⚠️ ${p}`).join("\n")}`);
      const rest=perms.filter(p=>!DANGER_PERMS.has(p));
      if(rest.length)L.push(`\n**عادية:**\n${rest.map(p=>`- ${p}`).join("\n")}`);
    }
    const vulns=res.vulnerabilities||[];
    if(vulns.length){
      L.push(`\n## الثغرات (${vulns.length})`);
      for(const v of vulns){
        L.push(`\n### [${(v.severity||"info").toUpperCase()}] ${v.title}`);
        L.push(`- التصنيف: ${v.category}`);
        if(v.description)L.push(`- ${v.description}`);
        if(v.evidence?.length)L.push(`- أدلة:\n${v.evidence.map((e:string)=>`  - \`${e}\``).join("\n")}`);
      }
    }
    if(intel){
      L.push(`\n## الاستخبارات`);
      (["ssl","root","crypto","secrets","urls"] as const).forEach(k=>{
        const arr=intel[k] as string[]|undefined;
        if(arr?.length){L.push(`\n**${k.toUpperCase()} (${arr.length}):**\n${arr.slice(0,50).map(x=>`- \`${x}\``).join("\n")}`);}
      });
    }
    const md=L.join("\n");
    const blob=new Blob([md],{type:"text/markdown;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a");a.href=url;a.download=`RE-report-${(aFile?.name||"file").replace(/\.[^.]+$/,"")}.md`;a.click();URL.revokeObjectURL(url);
    toast.success("تم تصدير التقرير");
  };
  // Parse the raw binary header of the uploaded file (DEX / PE / APK certificate).
  const doBinHeader=async()=>{
    if(!aFile)return;
    const ext=aFile.name.split(".").pop()?.toLowerCase()||"";
    const map:Record<string,{ep:string;title:string}>={dex:{ep:"parse-dex",title:"رأس DEX"},exe:{ep:"parse-pe",title:"رأس PE (EXE)"},dll:{ep:"parse-pe",title:"رأس PE (DLL)"},apk:{ep:"certificate",title:"شهادة التوقيع"}};
    const sel=map[ext];
    if(!sel){toast.error("مدعوم لـ DEX / EXE / DLL / APK فقط");return;}
    setBinLoading(true);setBinInfo(null);
    try{const fd=new FormData();fd.append("file",aFile);const r=await fetchRE(`/api/reverse/${sel.ep}`,{method:"POST",body:fd});const d=await r.json();if(!r.ok){toast.error(d.error||"فشل التحليل");return;}setBinInfo({title:sel.title,data:d});}catch(e:any){toast.error(e.message);}finally{setBinLoading(false);}
  };
  // Analyze a selected native .so/ELF file via readelf/nm/strings on the server.
  const doNativeAnalyze=async(node?:FileTreeNode)=>{
    const target=node||selNode;
    if(!target){toast.error("اختر ملف .so أولاً");return;}
    if(!iSess){toast.error("افتح ملفاً أولاً");return;}
    setNativeLoading(true);setNativeInfo(null);setNativeOpen(true);
    try{const r=await fetch("/api/reverse/native-analyze",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess,filePath:target.path})});const d=await r.json();if(!r.ok){toast.error(d.error||"فشل التحليل");setNativeOpen(false);return;}setNativeInfo({...d,_name:target.name});}catch(e:any){toast.error(e.message);setNativeOpen(false);}finally{setNativeLoading(false);}
  };
  const doAiAnalysis=async(type:string)=>{
    if(!selContent||selContent.startsWith("["))return;setAnalyzing(true);setShowAi(true);setAiText("");setAiVulns(null);
    try{const r=await fetchRE("/api/reverse/analyze",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:selContent,fileName:selNode?.name,analysisType:type})});const d=await r.json();if(!r.ok){toast.error(d.error);setShowAi(false);return;}setAiText(d.analysis);}catch(e:any){toast.error(e.message);setShowAi(false);}finally{setAnalyzing(false);}
  };
  // AI vulnerability scan of the currently-selected file (returns structured findings).
  const doAiVulnScan=async()=>{
    if(!selContent||selContent.startsWith("["))return;setAnalyzing(true);setShowAi(true);setAiText("");setAiVulns(null);
    try{const ext=selNode?.name?.split(".").pop()||"";const r=await fetchRE("/api/reverse/ai-vuln-scan",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:selContent,fileName:selNode?.name,fileType:ext})});const d=await r.json();if(!r.ok){toast.error(d.error);setShowAi(false);return;}const arr=Array.isArray(d)?d:(d.vulnerabilities||[]);setAiVulns(arr);if(arr.length===0)setAiText("لا ثغرات مكتشفة في هذا الملف.");}catch(e:any){toast.error(e.message);setShowAi(false);}finally{setAnalyzing(false);}
  };
  // Convert selected Smali file to readable Java via AI.
  const doSmaliToJava=async()=>{
    if(!selContent||selContent.startsWith("["))return;setAnalyzing(true);setShowAi(true);setAiText("");setAiVulns(null);
    try{const className=selNode?.name?.replace(/\.smali$/,"")||"Unknown";const r=await fetchRE("/api/reverse/ai-decompile-smali",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({smaliCode:selContent,className})});const d=await r.json();if(!r.ok){toast.error(d.error);setShowAi(false);return;}setAiText((d.javaCode||"// فشل التحويل")+(d.explanation?`\n\n/* الشرح:\n${d.explanation}\n*/`:""));}catch(e:any){toast.error(e.message);setShowAi(false);}finally{setAnalyzing(false);}
  };

  const cloneResultRef=useRef<any>(null);
  const cloneResolveRef=useRef<(()=>void)|null>(null);
  const handleCloneResult=useCallback((d:any)=>{cloneResultRef.current=d;},[]);
  const handleCloneComplete=useCallback(()=>{if(cloneResolveRef.current)cloneResolveRef.current();},[]);

  // ═══ TAB 2 HANDLERS ═══
  const doClone=async()=>{
    if(!cFile)return;setCloning(true);setCResult(null);setCloneLive(null);
    cloneResultRef.current=null;
    const fd=new FormData();fd.append("file",cFile);
    try{
      const upR=await fetchRE("/api/reverse/upload",{method:"POST",body:fd});
      const upD=await upR.json();
      if(!upR.ok){toast.error(upD.error||"فشل رفع الملف");setCloning(false);return;}
      const opts=encodeURIComponent(JSON.stringify(cOpts));
      const sseUrl=`/api/reverse/stream/clone?uploadId=${upD.uploadId}&opts=${opts}`;
      setCloneLive({sseUrl});
      await new Promise<void>((resolve)=>{cloneResolveRef.current=resolve;setTimeout(resolve,300000);});
      const cloneResult=cloneResultRef.current;
      if(cloneResult?.success&&cloneResult.downloadId){
        const dlR=await fetchRE(`/api/reverse/stream/download/${cloneResult.downloadId}`);
        if(dlR.ok){
          const blob=await dlR.blob();const dlUrl=URL.createObjectURL(blob);const a=document.createElement("a");a.href=dlUrl;
          const ext=cFile.name.split(".").pop()?.toLowerCase();
          const bn=cFile.name.replace(/\.[^.]+$/,"");a.download=ext==="apk"?`cloned-${bn}.apk`:`cloned-${bn}.zip`;a.click();
          setCResult({modifications:cloneResult.modifications||[],patchedFiles:cloneResult.patchedFiles||0,signed:cloneResult.signed||false,signatureVerified:cloneResult.signatureVerified||false,zipIntegrity:cloneResult.zipIntegrity||false,downloadUrl:dlUrl,installCommand:ext==="apk"?"adb install -r cloned-"+cFile.name:undefined,success:true,secrets:cloneResult.secrets||[],secretsFound:cloneResult.secretsFound||0,pythonAuditorUsed:cloneResult.pythonAuditorUsed||false,auditReport:cloneResult.auditReport||null,telegramSent:cloneResult.telegramSent||false});
          toast.success(cloneResult.signed?"🎉 استنساخ + توقيع — جاهز!":"✅ تم الاستنساخ");
        }else{setCResult({modifications:cloneResult.modifications||[],success:false});toast.error("فشل تحميل الملف المستنسخ");}
      }else{
        setCResult({modifications:cloneResult?.modifications||[],success:false});
        toast.error(cloneResult?.error||"فشل الاستنساخ");
      }
    }catch(e:any){toast.error(e.message);}finally{setCloning(false);}
  };

  // ═══ TAB 3 HANDLERS ═══
  const doEditDecomp=async()=>{
    if(!eFile)return;setEDecomp(true);setESess(null);setECache(new Map());setENode(null);setEContent("");
    editBufRef.current=eFile;const fd=new FormData();fd.append("file",eFile);
    try{const r=await fetchRE("/api/reverse/decompile-for-edit",{method:"POST",body:fd});const d=await r.json();if(!r.ok){toast.error(d.error);return;}setESess(d);setEType(d.fileType||"apk");setEMods(new Set());setSessMins(240);toast.success(`✅ ${d.fileCount} ملف [${(d.fileType||"apk").toUpperCase()}]`);}catch(e:any){toast.error(e.message);}finally{setEDecomp(false);}
  };

  const loadFile=useCallback(async(node:FileTreeNode)=>{
    if(node.type==="folder")return;setENode(node);setPending(null);
    if(eCache.has(node.path)){const c=eCache.get(node.path)!;setEContent(c);setEOrig(c);pushHistory(c,node.path,"فتح "+node.name);return;}
    if(!eSess)return;
    try{const r=await fetch("/api/reverse/file-content",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:eSess.sessionId,filePath:node.path})});const d=await r.json();if(!r.ok){setEContent(`[خطأ: ${d.error}]`);return;}const c=d.content??"";setECache(p=>new Map(p).set(node.path,c));setEContent(c);setEOrig(c);pushHistory(c,node.path,"فتح "+node.name);}catch{setEContent("[تعذر القراءة]");}
  },[eCache,eSess]);

  const doSave=async()=>{
    if(!eSess||!eNode)return;setSaving(true);
    try{const r=await fetch("/api/reverse/save-edit",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:eSess.sessionId,filePath:eNode.path,content:eContent})});const d=await r.json();if(!r.ok){toast.error(d.error);return;}setEMods(p=>new Set(p).add(eNode.path));setEOrig(eContent);setECache(p=>new Map(p).set(eNode.path,eContent));toast.success("✅ حفظ");}catch(e:any){toast.error(e.message);}finally{setSaving(false);}
  };

  const doSmartModify=async()=>{
    if(!eSess||!smartInst.trim())return;setSmarting(true);setSmartRes(null);
    try{const r=await fetchRE("/api/reverse/ai-smart-modify",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:eSess.sessionId,instruction:smartInst})});const d=await r.json();if(!r.ok){toast.error(d.error);return;}setSmartRes(d);if(d.filesModified>0){const i=await(await fetch(`/api/reverse/session/${eSess.sessionId}`,{credentials:"include"})).json();if(i.exists)setEMods(new Set(i.modifiedPaths));}toast.success(`✅ ${d.filesModified} ملف`);}catch(e:any){toast.error(e.message);}finally{setSmarting(false);}
  };

  const doSearch=async()=>{
    if(!sq.trim()||!eSess)return;setSearching(true);setSResults([]);
    try{const r=await fetch("/api/reverse/ai-search",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:eSess.sessionId,query:sq})});const d=await r.json();if(!r.ok){toast.error(d.error);return;}setSResults(d.results);}catch(e:any){toast.error(e.message);}finally{setSearching(false);}
  };

  const doAiModify=async()=>{
    if(!eContent||!aiInst||!eNode)return;setModifying(true);setPending(null);
    try{const r=await fetch("/api/reverse/ai-modify",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:eContent,instruction:aiInst,fileName:eNode.name})});const d=await r.json();if(!r.ok){toast.error(d.error);return;}setPending(d);}catch(e:any){toast.error(e.message);}finally{setModifying(false);}
  };
  const applyMod=()=>{if(!pending||!eNode)return;pushHistory(eContent,eNode.path,"قبل تعديل AI");setEContent(pending.modifiedCode);setPending(null);toast.success("تطبيق — اضغط حفظ");};

  const doBuild=async()=>{
    if(!eSess||eMods.size===0){toast.error("لا تعديلات!");return;}setBuilding(true);setBuildReport(null);
    try{
      await fetch(`/api/reverse/session/${eSess.sessionId}/keepalive`,{method:"POST",credentials:"include"});
      const r=await fetchRE("/api/reverse/rebuild",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:eSess.sessionId})});
      if(!r.ok){const d=await r.json();setBuildReport(d.steps?{steps:d.steps}:null);throw new Error(d.error||`فشل البناء (رمز: ${r.status})`);}
      // Parse build report from headers
      try{
        const stepsB64=r.headers.get("X-Build-Steps");
        const verifyB64=r.headers.get("X-Verification");
        const steps=stepsB64?JSON.parse(atob(stepsB64)):[];
        const verification=verifyB64?JSON.parse(atob(verifyB64)):undefined;
        setBuildReport({steps,verification});
      }catch{}
      const blob=await r.blob();const url=URL.createObjectURL(blob);
      const a=document.createElement("a");a.href=url;
      const isSigned=r.headers.get("X-APK-Signed")==="true";
      if(eType==="apk"){a.download=isSigned?"modified-signed.apk":"modified.apk";}else{a.download=`modified.${eType||"zip"}`;}
      a.click();URL.revokeObjectURL(url);
      toast.success(isSigned?"APK موقّع V1+V2+V3 وجاهز للتثبيت!":"تم البناء بنجاح — جاري التحميل");
    }catch(e:any){toast.error(`فشل البناء: ${e.message}`);}finally{setBuilding(false);}
  };

  const doApplyPatch=async(template:string,options?:{apiUrl?:string;apiReplace?:string})=>{
    if(!eSess){toast.error("لا توجد جلسة!");return;}setPatching(true);setPatchResult(null);
    try{
      const r=await fetchRE("/api/reverse/apply-patch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:eSess.sessionId,template,options})});
      const d=await r.json();if(!r.ok){toast.error(d.error||"فشل تطبيق القالب");return;}
      setPatchResult(d);
      // Refresh session info
      const sr=await fetch(`/api/reverse/session/${eSess.sessionId}`,{credentials:"include"});
      const sd=await sr.json();if(sd.exists){setEMods(new Set(sd.modifiedPaths));setSessMins(sd.minutesLeft??240);}
      toast.success(`${d.filesModified} تعديل تم تطبيقه`);
    }catch(e:any){toast.error(e.message);}finally{setPatching(false);}
  };

  const sharedTree:FileTreeNode[]=eSess?.structure||res?.structure||[];

  const sharedNodeRef=useRef<{intel:string;forensics:string}>({intel:"",forensics:""});

  const doSharedNodeSelect=async(node:FileTreeNode,target:"intel"|"forensics")=>{
    if(node.type==="folder")return;
    const setter=target==="intel"?setIntelSelContent:setForensicsSelContent;
    const nodeSetter=target==="intel"?setIntelSelNode:setForensicsSelNode;
    nodeSetter(node);
    sharedNodeRef.current[target]=node.path;
    if(eCache.has(node.path)){setter(eCache.get(node.path)!);return;}
    const sid=eSess?.sessionId||aSessId;
    if(!sid){
      const f=res?.files?.find(f2=>f2.path===node.path);
      if(f?.content){setter(f.content);return;}
      setter("// لا يوجد محتوى متاح");return;
    }
    try{
      const r=await fetch(`/api/reverse/file-content?sessionId=${sid}&filePath=${encodeURIComponent(node.path)}`,{credentials:"include"});
      if(sharedNodeRef.current[target]!==node.path)return;
      if(!r.ok){setter("// خطأ في تحميل الملف");return;}
      const d=await r.json();
      const content=d.content||"";
      eCache.set(node.path,content);
      setter(content);
    }catch{setter("// خطأ في الاتصال");}
  };

  // ═══ TAB 4 HANDLERS ═══
  const iSess=eSess?.sessionId||aSessId;
  // Stage 3 — one report merging findings from every section.
  const unifiedFindings=useMemo(()=>{
    const out:UFinding[]=[];
    collectFindings(res?.vulnerabilities,"تحليل",out);
    collectFindings(aiVulns,"تحليل AI",out);
    collectFindings(advScan,"فحص متقدم",out);
    collectFindings(cResult?.secrets,"استنساخ",out);
    collectFindings(cpResult,"اختراق سحابي",out);
    collectFindings(strixFindings,"Strix",out);
    (intel?.secrets||[]).slice(0,60).forEach(s=>out.push({source:"استخبارات",severity:"info",title:"سر/مفتاح مكتشف",detail:String(s).slice(0,200)}));
    const seen=new Set<string>(); const uniq:UFinding[]=[];
    for(const f of out){ const k=f.source+"|"+f.severity+"|"+f.title; if(seen.has(k))continue; seen.add(k); uniq.push(f); }
    const order:Record<string,number>={critical:0,high:1,medium:2,low:3,info:4};
    return uniq.sort((a,b)=>(order[a.severity]??9)-(order[b.severity]??9));
  },[res,aiVulns,advScan,cResult,cpResult,strixFindings,intel]);
  function exportUnifiedReport(fmt:"md"|"json"){
    const counts=unifiedFindings.reduce((a,f)=>{a[f.severity]=(a[f.severity]||0)+1;return a;},{} as Record<string,number>);
    let blob:Blob,name:string;
    if(fmt==="json"){ blob=new Blob([JSON.stringify({generatedAt:new Date().toISOString(),counts,findings:unifiedFindings},null,2)],{type:"application/json"}); name="hayo-unified-report.json"; }
    else{
      const L=["# تقرير الهندسة العكسية الموحّد","",`التاريخ: ${new Date().toLocaleString()}`,"",`الإجمالي: ${unifiedFindings.length} — حرج ${counts.critical||0} · عالٍ ${counts.high||0} · متوسط ${counts.medium||0} · منخفض ${counts.low||0} · معلومة ${counts.info||0}`,""];
      for(const f of unifiedFindings){ L.push(`## [${f.severity.toUpperCase()}] ${f.title}`); L.push(`المصدر: ${f.source}`); if(f.detail)L.push("",f.detail); L.push(""); }
      blob=new Blob([L.join("\n")],{type:"text/markdown"}); name="hayo-unified-report.md";
    }
    const url=URL.createObjectURL(blob); const a=document.createElement("a"); a.href=url; a.download=name; a.click(); URL.revokeObjectURL(url);
    toast.success("تم تنزيل التقرير");
  }
  const doIntel=async()=>{
    if(!iSess){toast.error("افتح ملفاً أولاً");return;}setIntelLoading(true);setIntel(null);
    try{const r=await fetchRE("/api/reverse/intelligence-report",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess})});const d=await r.json();if(!r.ok){toast.error(d.error);return;}setIntel(d);}catch(e:any){toast.error(e.message);}finally{setIntelLoading(false);}
  };
  const doRegex=async(pat?:string,cat?:string)=>{
    if(!iSess)return;setIrSearching(true);setIrRes([]);
    try{const r=await fetch("/api/reverse/regex-search",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess,pattern:pat||irPat,category:cat})});const d=await r.json();if(!r.ok){toast.error(d.error);return;}setIrRes(d.results);}catch(e:any){toast.error(e.message);}finally{setIrSearching(false);}
  };
  // Runs the four session-based analyzers in parallel and stores their results.
  const doAdvancedScan=async()=>{
    if(!iSess){toast.error("افتح ملفاً أولاً");return;}
    setAdvLoading(true);setAdvScan(null);
    const perms:string[]=res?.manifest?.permissions||[];
    const post=(ep:string,body:any)=>fetch(`/api/reverse/${ep}`,{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(r=>r.ok?r.json():null).catch(()=>null);
    try{
      const[malware,obf,net,perm]=await Promise.all([
        post("malware-scan",{sessionId:iSess,permissions:perms}),
        post("detect-obfuscation",{sessionId:iSess}),
        post("network-endpoints",{sessionId:iSess}),
        perms.length?post("permission-risk",{permissions:perms}):Promise.resolve(null),
      ]);
      setAdvScan({malware,obf,net,perm});
      toast.success("اكتمل الفحص المتقدم");
    }catch(e:any){toast.error(e.message||"فشل الفحص المتقدم");}finally{setAdvLoading(false);}
  };

  // ═══ TAB 5 HANDLERS ═══
  const doDecodeStrings=async()=>{
    if(!iSess){toast.error("افتح ملفاً أولاً");return;}setFDecodedLoading(true);setFDecoded([]);
    try{const r=await fetchRE("/api/reverse/decode-strings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess})});const d=await r.json();if(!r.ok)throw new Error(d.error);setFDecoded(d.decoded||[]);toast.success(`تم فك ${d.total||0} نص مشفر`);}catch(e:any){toast.error(e.message);}finally{setFDecodedLoading(false);}
  };
  const doXref=async()=>{
    if(!iSess||!fXrefQuery.trim()){toast.error("أدخل اسم كلاس أو ميثود");return;}setFXrefLoading(true);setFXref(null);
    try{const r=await fetchRE("/api/reverse/cross-reference",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess,target:fXrefQuery})});const d=await r.json();if(!r.ok)throw new Error(d.error);setFXref(d);toast.success(`${d.totalCount} مرجع`);}catch(e:any){toast.error(e.message);}finally{setFXrefLoading(false);}
  };
  const doHierarchy=async()=>{
    if(!iSess){toast.error("افتح ملفاً أولاً");return;}setFHierarchyLoading(true);setFHierarchy(null);
    try{const r=await fetchRE("/api/reverse/class-hierarchy",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess})});const d=await r.json();if(!r.ok)throw new Error(d.error);setFHierarchy(d);toast.success(`${d.stats?.totalClasses} كلاس`);}catch(e:any){toast.error(e.message);}finally{setFHierarchyLoading(false);}
  };
  const doDataFlow=async()=>{
    if(!iSess){toast.error("افتح ملفاً أولاً");return;}setFDataFlowLoading(true);setFDataFlow(null);
    try{const r=await fetchRE("/api/reverse/data-flow",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess})});const d=await r.json();if(!r.ok)throw new Error(d.error);setFDataFlow(d);toast.success("تحليل تدفق البيانات مكتمل");}catch(e:any){toast.error(e.message);}finally{setFDataFlowLoading(false);}
  };
  const doMethodSearch=async()=>{
    if(!iSess||!fMethodQuery.trim()){toast.error("أدخل اسم ميثود");return;}setFMethodLoading(true);setFMethodSearch(null);
    try{const r=await fetchRE("/api/reverse/method-search",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess,query:fMethodQuery})});const d=await r.json();if(!r.ok)throw new Error(d.error);setFMethodSearch(d);toast.success(`${d.totalFound} ميثود`);}catch(e:any){toast.error(e.message);}finally{setFMethodLoading(false);}
  };
  const doDiff=async()=>{
    if(!fDiffFile1||!fDiffFile2){toast.error("ارفع ملفين للمقارنة");return;}setFDiffLoading(true);setFDiff(null);
    try{const fd=new FormData();fd.append("file1",fDiffFile1);fd.append("file2",fDiffFile2);const r=await fetchRE("/api/reverse/diff",{method:"POST",body:fd});const d=await r.json();if(!r.ok)throw new Error(d.error);setFDiff(d);toast.success("المقارنة مكتملة");}catch(e:any){toast.error(e.message);}finally{setFDiffLoading(false);}
  };
  const doForensicReport=async()=>{
    if(!iSess){toast.error("افتح ملفاً أولاً");return;}setFReportLoading(true);
    try{const r=await fetchRE("/api/reverse/forensic-report",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:iSess,analyses:{decodedStrings:true,classHierarchy:true,dataFlow:true,networkEndpoints:true,obfuscation:true,malware:true}})});const d=await r.json();if(!r.ok)throw new Error(d.error);const blob=new Blob([JSON.stringify(d.report,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`forensic-report-${iSess}.json`;a.click();URL.revokeObjectURL(url);toast.success("تم تصدير التقرير");}catch(e:any){toast.error(e.message);}finally{setFReportLoading(false);}
  };

  // ═══ TAB 6 HANDLERS ═══
  const doCloudPentestFull=async()=>{
    if(!cpFile){toast.error("ارفع ملف APK أولاً");return;}
    setCpLoading(true);setCpResult(null);setCpShowReport(false);setCpActiveStep(1);setCpStepsRevealed([]);setHbResult(null);
    const revealStep=(n:number)=>setCpStepsRevealed(prev=>[...prev,n]);
    // 45 total phases: A(1-3) + B(4-8) + C(9-14) + D(15-21) + E(22-30) + F(31-33) + G(34-38) + H(39-42) + I(43-45)
    const totalSteps=45;
    let stepTimer:any;
    const simulateSteps=()=>{
      let s=1;
      revealStep(1);setCpActiveStep(1);
      stepTimer=setInterval(()=>{s++;if(s<=totalSteps){revealStep(s);setCpActiveStep(s);}else clearInterval(stepTimer);},800);
    };
    simulateSteps();
    try{
      const fd=new FormData();fd.append("file",cpFile);
      const r=await fetchRE("/api/reverse/unified-apk-scan",{method:"POST",body:fd},1200000);
      const d=await r.json();
      if(!r.ok)throw new Error(d.error);
      clearInterval(stepTimer);
      setCpStepsRevealed(Array.from({length:45},(_,i)=>i+1));setCpActiveStep(0);
      setCpResult(d);setCpExpanded(new Set(Array.from({length:45},(_,i)=>i+1)));
      if(d.headlessBrowser)setHbResult(d.headlessBrowser);
      const webScore=d.webPentest?.summary?.riskScore;
      const hbReqs=d.headlessBrowser?.network?.totalRequests||0;
      const backendExp=d.backendExposures?.totalBackendExposures||0;
      toast.success(`اكتمل الفحص الموحد — APK${webScore!=null?` · ويب: ${webScore}/100`:""}${hbReqs>0?` · ${hbReqs} طلب شبكة`:""}${backendExp>0?` · ${backendExp} backend exposure`:""}${d.cloneReport?.signatureVerified?" · التوقيع: ناجح":""}`);
    }catch(e:any){clearInterval(stepTimer);toast.error(e.message);}finally{setCpLoading(false);}
  };

  const doWebPentest=async()=>{
    if(!wpUrl.trim()){toast.error("أدخل رابط الموقع أولاً");return;}
    setWpLoading(true);setWpResult(null);setHbResult(null);setWpShowReport(false);setWpActiveStep(1);setWpStepsRevealed([]);
    const revealStep=(n:number)=>setWpStepsRevealed(prev=>[...prev,n]);
    const webStepTitles=["استطلاع","أسرار","Firebase","IDOR","مسارات","قواعد بيانات","Webhooks","سكريبت","تشفير","Firebase+","AWS","ترويسات","استخبارات","ترسانة","SQLi+XSS","SSRF+LFI","نطاقات","زاحف","كوكيز","DOM XSS","WAF","نماذج","SSTI+CmdI","HTTP+تسريب","مصادقة","🌐 Headless Launch","📡 Network Intercept","🔍 JS Runtime","🔗 API Discovery","⚡ Performance","🛡️ Security Audit","✅ Complete"];
    let stepTimer:any;
    const simulateSteps=()=>{
      let s=1;
      revealStep(1);setWpActiveStep(1);
      stepTimer=setInterval(()=>{s++;if(s<=32){revealStep(s);setWpActiveStep(s);}else clearInterval(stepTimer);},1400);
    };
    simulateSteps();
    try{
      const r=await fetchRE("/api/reverse/unified-web-scan",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:wpUrl.trim()})},900000);
      const d=await r.json();
      if(!r.ok)throw new Error(d.error);
      clearInterval(stepTimer);
      setWpStepsRevealed(Array.from({length:32},(_,i)=>i+1));setWpActiveStep(0);
      setWpResult(d);setWpExpanded(new Set(Array.from({length:32},(_,i)=>i+1)));
      if(d.headlessBrowser)setHbResult(d.headlessBrowser);
      toast.success(`اكتمل الفحص الموحد — درجة الخطورة: ${d.summary?.riskScore}/100 · ${d.headlessBrowser?.network?.totalRequests||0} طلب شبكة`);
    }catch(e:any){clearInterval(stepTimer);toast.error(e.message);}finally{setWpLoading(false);}
  };

  const doCloneWebsite=async(targetUrl?:string)=>{
    const urlToClone=targetUrl||cloneUrl||wpUrl;
    if(!urlToClone.trim()){toast.error("أدخل رابط الموقع أولاً");return;}
    setCloneLoading(true);setCloneResult(null);
    // Build intel payload from scan results
    const intel:any={};
    if(wpResult){
      if(wpResult.summary?.extractedEndpoints)intel.apis=wpResult.summary.extractedEndpoints.map((u:string)=>({url:u}));
      if(wpResult.exposedSecrets?.secrets)intel.secrets=wpResult.exposedSecrets.secrets;
      if(wpResult.summary?.technologies)intel.technologies=wpResult.summary.technologies;
      if(wpResult.crawler?.pages)intel.crawledPages=wpResult.crawler.pages.map((p:any)=>({url:p.url}));
      if(wpResult.headlessBrowser)intel.headlessBrowser=wpResult.headlessBrowser;
    }
    if(hbResult&&!intel.headlessBrowser){
      intel.headlessBrowser=hbResult;
    }
    try{
      const body:any={url:urlToClone.trim()};
      if(Object.keys(intel).length>0)body.intel=intel;
      const r=await fetchRE("/api/reverse/clone-website",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      const d=await r.json();
      if(!r.ok)throw new Error(d.error);
      setCloneResult(d);
      const intelMsg=d.intelUsed?.totalIntelUrls>0?` + ${d.intelUsed.totalIntelUrls} مورد من الفحص`:"";
      toast.success(`تم استنساخ الموقع — ${d.totalFiles} ملف (${d.totalSizeFormatted})${intelMsg}`);
    }catch(e:any){toast.error(`فشل الاستنساخ: ${e.message}`);}finally{setCloneLoading(false);}
  };

  const downloadClonedHtml=()=>{
    if(!cloneResult?.htmlContent)return;
    const blob=new Blob([cloneResult.htmlContent],{type:"text/html"});
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a");
    a.href=url;a.download=`cloned_${new URL(cloneResult.url).hostname}_${Date.now()}.html`;
    a.click();URL.revokeObjectURL(url);
  };

  const doHeadlessBrowserAnalysis=async()=>{
    const url=wpUrl.trim();
    if(!url){toast.error("أدخل رابط الموقع أولاً");return;}
    setHbLoading(true);setHbResult(null);setHbActivePhase(1);
    const phases=["launch","navigate","intercept","runtime","apis","performance","security","complete"];
    let phaseIdx=0;
    const timer=setInterval(()=>{phaseIdx++;if(phaseIdx<phases.length)setHbActivePhase(phaseIdx+1);else clearInterval(timer);},4000);
    try{
      const r=await fetchRE("/api/reverse/headless-analyze",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url})},600000);
      const d=await r.json();
      clearInterval(timer);
      if(!r.ok)throw new Error(d.error);
      setHbResult(d);setHbActivePhase(phases.length);
      toast.success(`تحليل Headless Browser — ${d.apis?.totalAPIs||0} API · ${d.network?.totalRequests||0} طلب · ${d.jsRuntime?.errors||0} خطأ`);
    }catch(e:any){clearInterval(timer);toast.error(`فشل التحليل: ${e.message}`);}finally{setHbLoading(false);}
  };

  const doWalletPentest=async()=>{
    if(!walAddr.trim()){toast.error("أدخل عنوان المحفظة أولاً");return;}
    setWalLoading(true);setWalResult(null);setWalShowReport(false);setWalActiveStep(1);setWalStepsRevealed([]);
    const revealStep=(n:number)=>setWalStepsRevealed(prev=>[...prev,n]);
    let stepTimer:any;
    const simulateSteps=()=>{
      let s=1;
      revealStep(1);setWalActiveStep(1);
      stepTimer=setInterval(()=>{s++;if(s<=12){revealStep(s);setWalActiveStep(s);}else clearInterval(stepTimer);},2500);
    };
    simulateSteps();
    try{
      const r=await fetchRE("/api/reverse/wallet-pentest-full",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({address:walAddr.trim(),chain:walChain})});
      const d=await r.json();
      if(!r.ok)throw new Error(d.error);
      clearInterval(stepTimer);
      setWalStepsRevealed([1,2,3,4,5,6,7,8,9,10,11,12]);setWalActiveStep(0);
      setWalResult(d);setWalExpanded(new Set([1,2,3,4,5,6,7,8,9,10,11,12]));
      toast.success(`اكتمل اختبار المحفظة — درجة الخطورة: ${d.summary?.riskScore}/100`);
    }catch(e:any){clearInterval(stepTimer);toast.error(e.message);}finally{setWalLoading(false);}
  };

  const doDeepFirebaseAudit=async()=>{
    if(!cpFile){toast.error("ارفع ملف APK أولاً");return;}
    setDfbLoading(true);setDfbResult(null);
    try{
      const fd=new FormData();fd.append("file",cpFile);
      const r=await fetchRE("/api/reverse/deep-firebase-audit",{method:"POST",body:fd});
      const d=await r.json();
      if(!r.ok)throw new Error(d.error);
      setDfbResult(d);
      toast.success(`تدقيق Firebase العميق — ${d.summary?.totalConfigs||0} إعدادات مكتشفة`);
    }catch(e:any){toast.error(e.message);}finally{setDfbLoading(false);}
  };

  const doFullAutoClone=async()=>{
    if(!cpFile){toast.error("ارفع ملف APK أولاً");return;}
    setFacLoading(true);setFacResult(null);setFacLogs([]);setFacActivePhase(0);setDfbResult(null);setCpResult(null);
    try{
      // Step 1: Upload APK
      const fd=new FormData();fd.append("file",cpFile);
      const upRes=await fetchRE("/api/reverse/upload",{method:"POST",body:fd});
      const upData=await upRes.json();
      if(!upRes.ok)throw new Error(upData.error||"فشل رفع الملف");
      const uploadId=upData.uploadId;

      // Step 2: SSE stream
      const sseUrl=`/api/reverse/stream/full-auto-clone?uploadId=${uploadId}&opts=${encodeURIComponent(JSON.stringify(facOpts))}`;
      const es=new EventSource(sseUrl);
      es.onmessage=(e:MessageEvent)=>{
        const msg=e.data as string;
        setFacLogs(prev=>[...prev,msg]);
        const phaseMatch=msg.match(/\[PHASE (\d)\/6\]/);
        if(phaseMatch)setFacActivePhase(parseInt(phaseMatch[1]));
      };
      es.addEventListener("result",(e:any)=>{
        try{
          const data=JSON.parse(e.data);
          setFacResult(data);
          if(data.success&&data.downloadId){
            toast.success("Full Auto Clone اكتمل بنجاح — جاري التحميل...");
            const a=document.createElement("a");
            a.href=`/api/reverse/stream/download/${data.downloadId}`;
            a.download=`fullclone-${cpFile?.name||"app.apk"}`;
            a.click();
          }else if(!data.success){
            toast.error(`فشل: ${data.error||"خطأ غير معروف"}`);
          }
        }catch{}
        es.close();setFacLoading(false);setFacActivePhase(0);
      });
      es.onerror=()=>{es.close();setFacLoading(false);toast.error("انقطع الاتصال");};
    }catch(e:any){toast.error(e.message);setFacLoading(false);}
  };

  // ═══ SEQUENTIAL PIPELINE ═══
  const doSequentialPipeline=async()=>{
    if(!cpFile){toast.error("ارفع ملف APK أولاً");return;}
    setSeqRunning(true);setSeqPhase(0);setSeqLogs([]);setSeqDone(false);
    setCpResult(null);setDfbResult(null);setFacResult(null);setFacLogs([]);setCpShowReport(false);
    setCpActiveStep(0);setCpStepsRevealed([]);setFacActivePhase(0);
    try{
      // Upload APK once
      const fd=new FormData();fd.append("file",cpFile);
      setSeqLogs(prev=>[...prev,"[PIPELINE] جاري رفع الملف..."]);
      const upRes=await fetchRE("/api/reverse/upload",{method:"POST",body:fd});
      const upData=await upRes.json();
      if(!upRes.ok)throw new Error(upData.error||"فشل رفع الملف");
      const uploadId=upData.uploadId;
      setSeqLogs(prev=>[...prev,`[PIPELINE] تم الرفع — uploadId: ${uploadId}`]);

      // SSE stream for sequential pipeline
      const sseUrl=`/api/reverse/stream/sequential-pipeline?uploadId=${uploadId}`;
      const es=new EventSource(sseUrl);

      es.onmessage=(e:MessageEvent)=>{
        const msg=e.data as string;
        setSeqLogs(prev=>[...prev,msg]);
        // Track phase from PHASE A/B/C markers
        if(msg.includes("[PHASE A]")&&!msg.includes("اكتمل"))setSeqPhase(1);
        if(msg.includes("[PHASE B]")&&!msg.includes("اكتمل"))setSeqPhase(2);
        if(msg.includes("[PHASE C]")&&!msg.includes("اكتمل"))setSeqPhase(3);
      };

      es.addEventListener("phase",(e:any)=>{
        try{
          const data=JSON.parse(e.data);
          if(data.status==="running")setSeqPhase(data.phase);
          if(data.name==="deep-firebase-audit"&&data.status==="done"&&data.result){
            setDfbResult(data.result);
            toast.success(`تدقيق Firebase — ${data.result?.summary?.totalConfigs||0} إعدادات`);
          }
          if(data.name==="cloud-pentest"&&data.status==="done"&&data.result){
            setCpResult(data.result);setCpStepsRevealed([1,2,3,4,5,6,7,8]);setCpActiveStep(0);
            setCpExpanded(new Set([1,2,3,4,5,6,7,8]));
            toast.success(`اختبار الاختراق — خطورة: ${data.result?.summary?.riskScore||0}/100`);
          }
          if(data.name==="full-auto-clone"&&data.status==="done"&&data.result){
            setFacResult(data.result);
            if(data.result.success&&data.result.downloadId){
              toast.success("Full Auto Clone اكتمل — جاري التحميل...");
              const a=document.createElement("a");
              a.href=`/api/reverse/stream/download/${data.result.downloadId}`;
              a.download=`fullclone-${cpFile?.name||"app.apk"}`;
              a.click();
            }
          }
        }catch{}
      });

      es.addEventListener("result",(e:any)=>{
        try{
          const data=JSON.parse(e.data);
          if(data.deepFirebase)setDfbResult(data.deepFirebase);
          if(data.cloudPentest){setCpResult(data.cloudPentest);setCpStepsRevealed([1,2,3,4,5,6,7,8,9,10,11,12,13,14]);setCpExpanded(new Set([1,2,3,4,5,6,7,8,9,10,11,12,13,14]));}
        }catch{}
        setSeqDone(true);setSeqPhase(0);setSeqRunning(false);
        toast.success("اكتمل الخط المتسلسل بالكامل!");
        es.close();
      });

      es.onerror=()=>{es.close();setSeqRunning(false);setSeqPhase(0);toast.error("انقطع الاتصال بالخط المتسلسل");};
    }catch(e:any){toast.error(e.message);setSeqRunning(false);setSeqPhase(0);}
  };

  // ═══ RENDER ═══
  const[showTools,setShowTools]=useState(false);
  const[tools,setTools]=useState<any>(null);
  const loadTools=async()=>{setShowTools(t=>!t);if(tools)return;try{const r=await fetch("/api/reverse/check-tools",{credentials:"include"});const d=await r.json();setTools(d);}catch{}};

  const tabs:{id:Tab;label:string;icon:any}[]=[{id:"analyze",label:"تحليل",icon:Eye},{id:"clone",label:"استنساخ",icon:GitBranch},{id:"edit",label:"تحرير & بناء",icon:Hammer},{id:"intel",label:"استخبارات",icon:Fingerprint},{id:"forensics",label:"طب شرعي",icon:Microscope},{id:"cloudpen",label:"اختراق سحابي",icon:Database},{id:"strix",label:"Strix",icon:Bug},{id:"report",label:"التقرير",icon:FileOutput}];

  // ═══ PLAN GATE — Professional & Business subscribers only ═══
  if(planResolved && !planAllowed){
    return(<DashboardLayout>
      <div className="flex items-center justify-center min-h-[70vh] px-4">
        <div className="glass-card gradient-border rounded-2xl p-8 md:p-12 max-w-lg w-full text-center space-y-6">
          <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-amber-500/20 to-orange-500/20 border border-amber-500/30 flex items-center justify-center mx-auto">
            <Lock className="w-8 h-8 text-amber-400"/>
          </div>
          <div className="space-y-2">
            <h2 className="font-heading text-2xl font-bold">{t("reverse.lockedTitle")}</h2>
            <p className="text-muted-foreground leading-relaxed">{t("reverse.lockedDesc")}</p>
          </div>
          <div className="flex items-center justify-center gap-2 text-sm">
            <span className="px-3 py-1 rounded-full bg-indigo-500/10 border border-indigo-500/30 text-indigo-300">🚀 {t("reverse.planPro")}</span>
            <span className="px-3 py-1 rounded-full bg-violet-500/10 border border-violet-500/30 text-violet-300">🏢 {t("reverse.planBusiness")}</span>
          </div>
          <div className="flex flex-wrap gap-3 justify-center pt-2">
            <Link href="/pricing">
              <Button size="lg" className="bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 text-white gap-2">
                <Rocket className="w-4 h-4"/>{t("reverse.lockedCta")}
              </Button>
            </Link>
            <Link href="/dashboard">
              <Button variant="outline" size="lg">{t("reverse.backDashboard")}</Button>
            </Link>
          </div>
        </div>
      </div>
    </DashboardLayout>);
  }

  return(<DashboardLayout>
    {/* Disclaimer */}
    <Dialog open={disc} onOpenChange={()=>{}}><DialogContent className="max-w-md" dir="rtl"><DialogHeader><DialogTitle className="flex items-center gap-2"><AlertTriangle className="w-5 h-5 text-amber-400"/>تنبيه قانوني</DialogTitle><DialogDescription asChild><div className="text-right text-sm space-y-2"><span className="block">للاستخدام المشروع فقط:</span><span className="block text-emerald-400 text-xs">✅ تفكيك تطبيقاتك · استعادة كود · تحليل أمني</span><span className="block text-red-400 text-xs">❌ تطبيقات الآخرين بدون إذن</span></div></DialogDescription></DialogHeader><DialogFooter><Button onClick={acceptDisc} className="w-full">أوافق</Button></DialogFooter></DialogContent></Dialog>

    <style>{`
      .re-cyber{ position:relative; }
      .re-cyber-bg{ position:absolute; inset:0; z-index:0; pointer-events:none; overflow:hidden;
        background:
          radial-gradient(ellipse at 50% -10%, rgba(16,185,129,.12), transparent 55%),
          radial-gradient(ellipse at 95% 100%, rgba(34,211,238,.10), transparent 50%),
          linear-gradient(rgba(16,185,129,.05) 1px, transparent 1px) 0 0/34px 34px,
          linear-gradient(90deg, rgba(16,185,129,.05) 1px, transparent 1px) 0 0/34px 34px;
        -webkit-mask-image: radial-gradient(ellipse at 50% 25%, #000 55%, transparent 92%);
        mask-image: radial-gradient(ellipse at 50% 25%, #000 55%, transparent 92%);
        animation: reGrid 22s linear infinite; }
      @keyframes reGrid{ from{background-position:0 0,0 0,0 0,0 0} to{background-position:0 0,0 0,0 340px,340px 0} }
      .re-cyber-bg::after{ content:""; position:absolute; left:0; right:0; height:140px; top:-140px;
        background:linear-gradient(180deg, transparent, rgba(34,211,238,.07) 45%, rgba(16,185,129,.07) 55%, transparent);
        animation: reScan 7s linear infinite; }
      @keyframes reScan{ 0%{top:-140px} 100%{top:110%} }
      .re-cyber > *:not(.re-cyber-bg){ position:relative; z-index:1; }
      .re-glow{ text-shadow:0 0 6px currentColor, 0 0 18px currentColor; }
      /* auto-glow every gradient clip-text heading */
      .re-cyber [class*="bg-clip-text"]{ filter: drop-shadow(0 0 7px rgba(34,211,238,.35)); }
      /* neon focus ring on inputs */
      .re-cyber input:focus, .re-cyber textarea:focus{ box-shadow:0 0 0 1px rgba(16,185,129,.5), 0 0 18px rgba(16,185,129,.25) !important; border-color:rgba(16,185,129,.6) !important; }
      /* subtle glow lift on the big gradient action buttons */
      .re-cyber button[class*="from-"][class*="to-"]{ box-shadow:0 0 22px rgba(16,185,129,.18); }
      .re-cyber button[class*="from-"][class*="to-"]:hover{ box-shadow:0 0 30px rgba(34,211,238,.35); }
      @media (prefers-reduced-motion: reduce){ .re-cyber-bg, .re-cyber-bg::after{ animation:none; } }
    `}</style>
    <div className="re-cyber flex flex-col h-full p-4 gap-4" dir="rtl">
      <div className="re-cyber-bg" aria-hidden="true" />
      {/* Header */}
      <div className="flex items-center gap-3">
        <div className="relative shrink-0"><div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-500/30 to-cyan-500/30 flex items-center justify-center border border-emerald-500/40 shadow-[0_0_12px_rgba(16,185,129,0.25)]"><ScanSearch className="w-5 h-5 text-emerald-400"/></div><span className="absolute -top-1.5 -left-1.5 text-[8px] font-black bg-gradient-to-r from-emerald-400 to-cyan-400 text-black px-1.5 py-0.5 rounded-full shadow-[0_0_6px_rgba(16,185,129,0.6)]">v4</span></div>
        <div className="flex-1 min-w-0">
          <h1 className="text-lg font-black tracking-widest bg-gradient-to-l from-emerald-400 via-cyan-300 to-blue-400 bg-clip-text text-transparent leading-tight">RE:PLATFORM</h1>
          <div className="flex flex-wrap gap-1 mt-0.5">
            {ALL_FORMATS.map(f=>(
              <span key={f} className="text-[9px] font-bold font-mono px-1.5 py-0.5 rounded border border-emerald-500/20 bg-emerald-500/5 text-emerald-400/70 hover:bg-emerald-500/20 hover:text-emerald-300 hover:border-emerald-500/40 hover:scale-105 transition-all cursor-default select-none">{f.toUpperCase()}</span>
            ))}
          </div>
        </div>
        <button onClick={loadTools} title="أدوات مثبّتة" className={`mr-auto p-2 rounded-lg border transition-all ${showTools?"bg-emerald-500/20 border-emerald-500/40 text-emerald-400":"border-border text-muted-foreground hover:text-foreground hover:bg-muted/30"}`}>
          <Wrench className="w-4 h-4"/>
        </button>
        <button onClick={()=>setShowKeys(k=>!k)} title="اختصارات لوحة المفاتيح" className={`p-2 rounded-lg border transition-all ${showKeys?"bg-primary/20 border-primary/40 text-primary":"border-border text-muted-foreground hover:text-foreground hover:bg-muted/30"}`}>
          <Keyboard className="w-4 h-4"/>
        </button>
      </div>

      {showTools&&<div className="bg-card/70 backdrop-blur-sm border border-emerald-500/30 rounded-2xl p-4 animate-in fade-in slide-in-from-top-2 duration-200">
        <div className="flex items-center gap-2 mb-3"><Wrench className="w-4 h-4 text-emerald-400"/><span className="text-sm font-semibold">أدوات الهندسة العكسية المثبّتة</span><button onClick={()=>setShowTools(false)} className="mr-auto text-muted-foreground hover:text-foreground"><X className="w-4 h-4"/></button></div>
        {!tools?<div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin"/>جاري الفحص...</div>:
        <div>
        <div className="text-[10px] text-muted-foreground mb-1.5 font-semibold">أدوات Android / APK</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
          {([
            ["Java JDK 17","javaAvailable","☕"],
            ["APKTool","apkToolAvailable","📦"],
            ["JADX","jadxVersion","🔍"],
            ["APKTool v","apkToolVersion","📋"],
            ["jarsigner","jarsignerAvailable","✍️"],
            ["keytool","keytoolAvailable","🔑"],
            ["Keystore","keystoreExists","🔐"],
            ["zipalign","zipalignAvailable","📐"],
            ["apksigner","apksignerAvailable","🔏"],
            ["aapt2","aapt2Available","📱"],
            ["dex2jar","dex2jarAvailable","🔄"],
          ] as const).map(([name,key,icon])=>{
            const val=tools[key];
            const ok=val&&val!==null&&val!==false;
            return(<div key={name} className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border text-xs ${ok?"bg-emerald-500/5 border-emerald-500/20 text-emerald-300":"bg-red-500/5 border-red-500/20 text-red-400"}`}>
              <span>{icon}</span><span className="font-medium">{name}</span><span className="mr-auto text-[10px]">{ok?(typeof val==="string"?val:"✅"):"❌"}</span>
            </div>);
          })}
        </div>
        <div className="text-[10px] text-muted-foreground mb-1.5 font-semibold">أدوات التحليل الثنائي</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
          {([
            ["readelf","readelfAvailable","📊"],
            ["objdump","objdumpAvailable","⚙️"],
            ["strings","stringsAvailable","🔤"],
            ["xxd","xxdAvailable","🔢"],
            ["nm","nmAvailable","🏷️"],
            ["file","fileAvailable","📄"],
            ["binwalk","binwalkAvailable","🔬"],
            ["radare2","r2Available","🛠️"],
          ] as const).map(([name,key,icon])=>{
            const val=tools[key];
            const ok=val&&val!==null&&val!==false;
            return(<div key={name} className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border text-xs ${ok?"bg-emerald-500/5 border-emerald-500/20 text-emerald-300":"bg-red-500/5 border-red-500/20 text-red-400"}`}>
              <span>{icon}</span><span className="font-medium">{name}</span><span className="mr-auto text-[10px]">{ok?(typeof val==="string"?val:"✅"):"❌"}</span>
            </div>);
          })}
        </div>
        <div className="text-[10px] text-muted-foreground mb-1.5 font-semibold">أدوات إضافية</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {([
            ["Python3","python3Available","🐍"],
            ["wasm2wat","wasm2watAvailable","🌐"],
            ["UPX","upxAvailable","📦"],
            ["strace","straceAvailable","🔍"],
            ["ltrace","ltraceAvailable","📡"],
          ] as const).map(([name,key,icon])=>{
            const val=tools[key];
            const ok=val&&val!==null&&val!==false;
            return(<div key={name} className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border text-xs ${ok?"bg-emerald-500/5 border-emerald-500/20 text-emerald-300":"bg-red-500/5 border-red-500/20 text-red-400"}`}>
              <span>{icon}</span><span className="font-medium">{name}</span><span className="mr-auto text-[10px]">{ok?(typeof val==="string"?val:"✅"):"❌"}</span>
            </div>);
          })}
        </div>
        <div className="text-[10px] text-muted-foreground mb-1.5 mt-3 font-semibold">🛡️ محرك اختبار الاختراق</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {([
            ["APKiD","apkidAvailable","🧬"],
            ["nuclei","nucleiAvailable","🌐"],
            ["radare2","r2Available","🛠️"],
          ] as const).map(([name,key,icon])=>{
            const val=tools[key];
            const ok=val&&val!==null&&val!==false;
            return(<div key={name} className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border text-xs ${ok?"bg-emerald-500/5 border-emerald-500/20 text-emerald-300":"bg-red-500/5 border-red-500/20 text-red-400"}`}>
              <span>{icon}</span><span className="font-medium">{name}</span><span className="mr-auto text-[10px]">{ok?(typeof val==="string"?val:"✅"):"❌"}</span>
            </div>);
          })}
        </div>
        </div>}
      </div>}

      {/* Keyboard shortcuts panel */}
      {showKeys&&<div className="bg-card/70 backdrop-blur-sm border border-primary/30 rounded-2xl p-4 animate-in fade-in slide-in-from-top-2 duration-200">
        <div className="flex items-center gap-2 mb-3"><Keyboard className="w-4 h-4 text-primary"/><span className="text-sm font-semibold">اختصارات لوحة المفاتيح</span><button onClick={()=>setShowKeys(false)} className="mr-auto text-muted-foreground hover:text-foreground"><X className="w-4 h-4"/></button></div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {([
            ["Ctrl + S","حفظ الملف الحالي","text-emerald-400"],
            ["Ctrl + B","بناء APK / تعديل","text-blue-400"],
            ["Ctrl + F","البحث في الشجرة","text-violet-400"],
          ] as const).map(([keys,desc,cls])=>(
            <div key={keys} className="flex items-center gap-3 bg-muted/20 rounded-xl px-3 py-2.5 border border-border">
              <kbd className={`font-mono text-[11px] font-bold px-2 py-0.5 rounded-md border ${cls} border-current bg-current/10 shrink-0`}>{keys}</kbd>
              <span className="text-xs text-muted-foreground">{desc}</span>
            </div>
          ))}
        </div>
      </div>}

      {/* Tabs */}
      <div className="flex gap-1 bg-muted/30 rounded-xl p-1 self-start border border-border flex-wrap">
        {tabs.map(t=>{
          const hasSession=(t.id==="intel"||t.id==="forensics")&&!!iSess;
          return(<button key={t.id} onClick={()=>setTab(t.id)} className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all relative ${tab===t.id?"bg-card shadow text-foreground border border-border":"text-muted-foreground hover:text-foreground"}`}><t.icon className="w-4 h-4"/>{t.label}{hasSession&&<span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"/>}</button>);
        })}
        {eSess&&<span className="self-center text-[10px] text-muted-foreground mr-2">⏱{sessMins}م</span>}
      </div>

      {/* ═══ TAB 1: ANALYZE ═══ */}
      {tab==="analyze"&&<div className="flex-1 grid grid-cols-1 lg:grid-cols-[280px_240px_1fr] gap-4 min-h-0">
        {/* Upload + Info */}
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-xs text-muted-foreground bg-emerald-500/5 border border-emerald-500/20 rounded-lg px-3 py-2"><Info className="w-3.5 h-3.5 text-emerald-400 shrink-0"/><span>تفكيك <b className="text-emerald-300">5</b> · تحليل <b className="text-emerald-300">3</b> نقاط</span></div>
          <div className={`border-2 border-dashed rounded-2xl p-5 text-center cursor-pointer transition-all ${drag?"border-emerald-400 bg-emerald-500/10":"border-border hover:border-emerald-400/50"}`} onDragOver={e=>{e.preventDefault();setDrag(true);}} onDragLeave={()=>setDrag(false)} onDrop={e=>{e.preventDefault();setDrag(false);const f=e.dataTransfer.files[0];if(f&&valid(f)){setAFile(f);setRes(null);}}} onClick={()=>fRef.current?.click()}>
            <input ref={fRef} type="file" accept={ACCEPT_STR} className="hidden" onChange={e=>{const f=e.target.files?.[0];if(f&&valid(f)){setAFile(f);setRes(null);}}}/>
            {aFile?<div className="space-y-2"><div className="text-3xl">{FMT_ICON[aFile.name.split(".").pop()?.toLowerCase()||""]||"📦"}</div><p className="font-medium text-sm truncate">{aFile.name}</p><p className="text-xs text-muted-foreground">{fmtB(aFile.size)}</p><button onClick={e=>{e.stopPropagation();setAFile(null);setRes(null);}} className="text-xs text-red-400"><X className="w-3 h-3 inline"/>تغيير</button></div>
            :<div className="space-y-2"><Upload className="w-8 h-8 mx-auto text-muted-foreground"/><p className="text-sm font-medium">اسحب أو انقر</p><p className="text-[10px] text-muted-foreground">{ALL_FORMATS.map(f=>f.toUpperCase()).join(" · ")}</p></div>}
          </div>
          {aFile&&!res&&!decomp&&<Button onClick={doDecompile} className="w-full gap-2 bg-emerald-600 hover:bg-emerald-700 py-5"><Binary className="w-4 h-4"/>تفكيك</Button>}
          {aFile&&["dex","exe","dll","apk"].includes(aFile.name.split(".").pop()?.toLowerCase()||"")&&<div className="space-y-2">
            <Button onClick={doBinHeader} disabled={binLoading} variant="outline" className="w-full gap-2 h-9 border-blue-500/30 text-blue-300">{binLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<FileJson className="w-4 h-4"/>}تحليل الرأس الثنائي</Button>
            {binInfo&&<div className="bg-card/70 backdrop-blur-sm border border-blue-500/20 rounded-xl p-3 space-y-1.5">
              <div className="text-xs font-semibold text-blue-300 flex items-center gap-1.5"><FileJson className="w-3.5 h-3.5"/>{binInfo.title}</div>
              <div className="max-h-48 overflow-y-auto space-y-0.5">{Object.entries(binInfo.data).filter(([,v])=>v==null||typeof v!=="object").map(([k,v])=><div key={k} className="flex items-center justify-between gap-2 text-[10px] bg-muted/20 rounded px-2 py-1"><span className="text-muted-foreground shrink-0">{k}</span><span className="font-mono text-blue-200/80 truncate text-left" title={String(v)}>{String(v)}</span></div>)}</div>
            </div>}
          </div>}
          {decomp&&<><ProgressSteps step={decompStep}/>{liveStream&&<LiveTerminal sseUrl={liveStream.sseUrl} onResult={handleDecompResult} onComplete={handleDecompComplete}/>}</>}
          {res&&<div className="space-y-2">
            {/* Stats header */}
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0"/>
              <span className="text-sm font-bold text-emerald-300">اكتمل التفكيك</span>
              <div className="mr-auto flex items-center gap-1">
                <Button size="sm" variant="outline" onClick={exportReport} className="h-7 text-[10px] gap-1 border-violet-500/30 text-violet-300"><FileOutput className="w-3 h-3"/>تقرير</Button>
                {dlId&&<Button size="sm" variant="outline" onClick={()=>window.open(`/api/reverse/download/${dlId}`,"_blank")} className="h-7 text-[10px] gap-1 border-emerald-500/30"><Archive className="w-3 h-3"/>ZIP</Button>}
              </div>
            </div>
            {/* 4 animated stat cards */}
            <div className="grid grid-cols-2 gap-1.5">
              {([
                {icon:Database,  label:"الملفات",  value:String(res.totalFiles),     color:"text-emerald-300",bg:"from-emerald-500/10 to-emerald-500/5",border:"border-emerald-500/25",delay:0},
                {icon:BarChart3, label:"الحجم",    value:fmtB(res.totalSize),         color:"text-cyan-300",   bg:"from-cyan-500/10 to-cyan-500/5",   border:"border-cyan-500/25",   delay:80},
                {icon:FileCode2, label:"الصيغة",   value:(res.formatLabel||res.fileType||"—").toUpperCase(), color:"text-blue-300",bg:"from-blue-500/10 to-blue-500/5",border:"border-blue-500/25",delay:160},
                {icon:Sparkles, label:"نموذج AI", value:res.metadata?.aiModelUsed?res.metadata.aiModelUsed.replace("claude-","").replace("gpt-","GPT-").slice(0,10):"—",color:"text-violet-300",bg:"from-violet-500/10 to-violet-500/5",border:"border-violet-500/25",delay:240},
              ]).map(({icon:Icon,label,value,color,bg,border,delay})=>(
                <div key={label}
                  className={`bg-gradient-to-br ${bg} border ${border} rounded-xl p-2.5 text-center transition-all duration-500`}
                  style={{
                    opacity: statsAnim?1:0,
                    transform: statsAnim?"translateY(0)":"translateY(8px)",
                    transitionDelay:`${delay}ms`,
                  }}>
                  <Icon className={`w-3.5 h-3.5 mx-auto mb-1 ${color} opacity-70`}/>
                  <div className={`text-base font-black ${color} leading-tight truncate`}>{value}</div>
                  <div className="text-[9px] text-muted-foreground mt-0.5">{label}</div>
                </div>
              ))}
            </div>
          </div>}
          {res&&aSessId&&<div className="bg-gradient-to-br from-cyan-500/10 to-violet-500/10 border border-cyan-500/30 rounded-xl p-3 space-y-2 animate-in fade-in slide-in-from-top-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-cyan-300"><Zap className="w-4 h-4"/>الملف جاهز للتحليل المتقدم</div>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={()=>{setTab("intel");setTimeout(()=>doIntel(),300);}} className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-cyan-500/10 border border-cyan-500/30 text-cyan-300 hover:bg-cyan-500/20 transition-all text-xs font-medium"><Fingerprint className="w-4 h-4"/>استخبارات تلقائية</button>
              <button onClick={()=>{setTab("forensics");setTimeout(()=>doDecodeStrings(),300);}} className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-violet-500/10 border border-violet-500/30 text-violet-300 hover:bg-violet-500/20 transition-all text-xs font-medium"><Microscope className="w-4 h-4"/>طب شرعي تلقائي</button>
            </div>
            <button onClick={async()=>{toast.info("جاري التحليل الشامل...");setTab("intel");setTimeout(async()=>{await doIntel();setTab("forensics");setTimeout(()=>doDecodeStrings(),300);},300);}} className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-gradient-to-r from-cyan-600/80 to-violet-600/80 text-white hover:from-cyan-500 hover:to-violet-500 transition-all text-xs font-bold"><Sparkles className="w-4 h-4"/>تحليل تلقائي شامل (استخبارات + طب شرعي)</button>
          </div>}
          {res?.manifest?.permissions?.length>0&&<div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl p-3 space-y-2"><div className="flex items-center gap-2 text-sm font-semibold"><FileJson className="w-4 h-4 text-blue-400"/>صلاحيات</div><div className="max-h-32 overflow-y-auto space-y-0.5">{res.manifest.permissions.map((p:string)=><div key={p} className="flex items-center gap-1.5 text-xs">{DANGER_PERMS.has(p)?<Unlock className="w-3 h-3 text-red-400"/>:<Lock className="w-3 h-3 text-muted-foreground"/>}<span className={DANGER_PERMS.has(p)?"text-red-300":"text-muted-foreground"}>{p}</span></div>)}</div></div>}
          {res?.vulnerabilities&&res.vulnerabilities.length>0&&<VPanel findings={res.vulnerabilities}/>}
          {/* Global code search — searches inside every file's content */}
          {res&&<div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl p-3 space-y-2">
            <div className="flex items-center gap-2 text-sm font-semibold"><Search className="w-4 h-4 text-violet-400"/>بحث شامل في الكود</div>
            <p className="text-[10px] text-muted-foreground">يبحث داخل محتوى كل الملفات (نص أو Regex)</p>
            <div className="flex gap-1.5">
              <input value={codeQuery} onChange={e=>setCodeQuery(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doCodeSearch()} placeholder="مثال: isPremium|api[_-]?key" className="flex-1 bg-muted/30 border border-border rounded-lg px-2 py-1.5 text-xs font-mono text-right placeholder:text-muted-foreground/50 min-w-0" disabled={codeSearching}/>
              <Button size="sm" onClick={doCodeSearch} disabled={codeSearching||!codeQuery.trim()} className="h-8 w-8 p-0 shrink-0">{codeSearching?<Loader2 className="w-3.5 h-3.5 animate-spin"/>:<Search className="w-3.5 h-3.5"/>}</Button>
            </div>
            {codeRes.length>0&&<div className="space-y-1 max-h-56 overflow-y-auto">
              <div className="text-[10px] text-muted-foreground">{codeRes.length} نتيجة</div>
              {codeRes.slice(0,100).map((r:any,i:number)=><button key={i} onClick={()=>openCodeResult(r.filePath)} className="w-full text-right bg-muted/20 hover:bg-violet-500/10 rounded-lg px-2 py-1.5 border border-border/50 hover:border-violet-500/30 transition-all">
                <div className="flex items-center gap-1.5 text-[11px]"><span className="text-violet-300 font-mono truncate flex-1">{(r.filePath||"").split("/").pop()}</span>{r.line!=null&&<span className="text-muted-foreground/60 shrink-0">:{r.line}</span>}</div>
                {r.context&&<div className="font-mono text-[10px] text-muted-foreground/70 truncate mt-0.5">{r.context}</div>}
              </button>)}
            </div>}
          </div>}
        </div>
        {/* Tree */}
        <div className="bg-card/70 backdrop-blur-sm border border-border rounded-2xl overflow-hidden flex flex-col">
          <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border bg-muted/20"><FolderOpen className="w-4 h-4 text-amber-400"/><span className="text-sm font-medium">الملفات</span>{res&&<span className="mr-auto text-xs text-muted-foreground">{res.totalFiles}</span>}</div>
          {res&&<div className="px-2 pt-2 pb-1 border-b border-border/50"><div className="flex items-center gap-1.5 bg-muted/30 border border-border rounded-lg px-2 py-1"><Search className="w-3 h-3 text-muted-foreground shrink-0"/><input value={treeFilter} onChange={e=>setTreeFilter(e.target.value)} placeholder="بحث في الملفات..." className="flex-1 bg-transparent text-xs outline-none text-right placeholder:text-muted-foreground/50 min-w-0"/>{treeFilter&&<button onClick={()=>setTreeFilter("")} className="shrink-0"><X className="w-3 h-3 text-muted-foreground hover:text-foreground"/></button>}</div></div>}
          <div className="flex-1 overflow-y-auto p-1">{!res?<div className="flex flex-col items-center justify-center h-full py-12 text-muted-foreground text-sm"><FolderOpen className="w-10 h-10 mb-2 opacity-20"/><p>ارفع ملفاً</p></div>:res.structure.map((n,i)=><TNode key={i} node={n} onSelect={doSelNode} sel={selNode?.path||""} filter={treeFilter}/>)}</div>
        </div>
        {/* Viewer */}
        <div className="flex flex-col gap-3 min-h-0">
          <div className="bg-card/70 backdrop-blur-sm border border-border rounded-2xl overflow-hidden flex flex-col" style={{minHeight:"300px",flex:1}}>
            <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-muted/20 shrink-0">
              <FileCode2 className="w-4 h-4 text-primary"/><span className="text-sm font-medium truncate flex-1">{selNode?.name||"اختر ملفاً"}</span>
              {selNode?.name?.toLowerCase().endsWith(".so")&&<Button size="sm" variant="outline" onClick={()=>doNativeAnalyze()} disabled={nativeLoading} className="h-7 px-2 text-xs gap-1 border-blue-500/30 text-blue-300 mr-auto"><Cpu className="w-3.5 h-3.5"/>تحليل native</Button>}
              {selContent&&!selContent.startsWith("[")&&<div className="flex items-center gap-1">
                <DropdownMenu><DropdownMenuTrigger asChild><Button size="sm" variant="outline" disabled={analyzing} className="gap-1.5 h-7 px-2 text-xs border-primary/30"><Bot className="w-3.5 h-3.5 text-primary"/>AI<ChevronDown className="w-3 h-3"/></Button></DropdownMenuTrigger><DropdownMenuContent align="start" className="w-40 z-50"><DropdownMenuItem onClick={()=>doAiAnalysis("explain")} className="gap-2 text-xs cursor-pointer"><BookOpen className="w-3 h-3"/>شرح</DropdownMenuItem><DropdownMenuItem onClick={()=>doAiAnalysis("security")} className="gap-2 text-xs cursor-pointer"><Shield className="w-3 h-3 text-red-400"/>أمني</DropdownMenuItem><DropdownMenuItem onClick={()=>doAiAnalysis("logic")} className="gap-2 text-xs cursor-pointer"><Wrench className="w-3 h-3 text-blue-400"/>منطق</DropdownMenuItem><DropdownMenuItem onClick={()=>doAiAnalysis("full")} className="gap-2 text-xs cursor-pointer"><Bot className="w-3 h-3 text-primary"/>شامل</DropdownMenuItem><DropdownMenuItem onClick={()=>doAiVulnScan()} className="gap-2 text-xs cursor-pointer"><Bug className="w-3 h-3 text-orange-400"/>فحص ثغرات</DropdownMenuItem>{selNode?.name?.endsWith(".smali")&&<DropdownMenuItem onClick={()=>doSmaliToJava()} className="gap-2 text-xs cursor-pointer"><Code className="w-3 h-3 text-emerald-400"/>Smali → Java</DropdownMenuItem>}</DropdownMenuContent></DropdownMenu>
                <Button size="sm" variant="ghost" onClick={()=>{navigator.clipboard.writeText(selContent);toast.success("نسخ");}} className="h-7 w-7 p-0"><Copy className="w-3.5 h-3.5"/></Button>
                <Button size="sm" variant="ghost" onClick={()=>{const b=new Blob([selContent],{type:"text/plain"});const u=URL.createObjectURL(b);const a=document.createElement("a");a.href=u;a.download=selNode?.name||"file";a.click();}} className="h-7 w-7 p-0"><Download className="w-3.5 h-3.5"/></Button>
              </div>}
            </div>
            <div className="flex-1 min-h-0">{selBinary
              ?<BinaryHexViewer file={selBinary} sessionId={aSessId||eSess?.sessionId}/>
              :selContent
              ?<Editor
                  height="100%"
                  language={lang(selNode?.name?.includes(".")?"."+selNode.name.split(".").pop()!:"")}
                  value={selContent}
                  theme={selNode?.name?.endsWith(".smali")?"smali-dark":"vs-dark"}
                  beforeMount={registerSmaliLanguage}
                  options={{
                    readOnly:true,
                    minimap:{enabled:false},
                    fontSize:12,
                    wordWrap:"on",
                    scrollBeyondLastLine:false,
                    renderLineHighlight:"none",
                    lineNumbers:"on",
                    folding:true,
                    automaticLayout:true,
                  }}
                />
              :<div className="flex flex-col items-center justify-center h-full p-6 gap-4 text-center">
                  <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-500/20 to-cyan-500/20 border border-emerald-500/30 flex items-center justify-center"><FileCode2 className="w-7 h-7 text-emerald-400 opacity-60"/></div>
                  <div><p className="text-sm font-semibold text-muted-foreground">اختر ملفاً من الشجرة</p><p className="text-[11px] text-muted-foreground/50 mt-1">لعرض الكود مع تلوين صياغي كامل</p></div>
                  <div className="w-full max-w-[220px] space-y-1.5">
                    {([
                      [Database,"قراءة البنية الداخلية","text-emerald-400"],
                      [Activity,"تحليل السلوك والأذونات","text-blue-400"],
                      [TrendingUp,"كشف الثغرات الأمنية","text-orange-400"],
                    ] as const).map(([Icon,label,cls])=>(
                      <div key={label} className="flex items-center gap-2 bg-muted/20 rounded-lg px-3 py-2 border border-border/50">
                        <Icon className={`w-3.5 h-3.5 shrink-0 ${cls}`}/>
                        <span className="text-[11px] text-muted-foreground">{label}</span>
                      </div>
                    ))}
                  </div>
                </div>}</div>
          </div>
          {showAi&&<div className="bg-card/70 backdrop-blur-sm border border-primary/30 rounded-2xl overflow-hidden flex flex-col" style={{maxHeight:"380px"}}><div className="flex items-center gap-2 px-3 py-2.5 border-b border-border bg-primary/5 shrink-0"><Bot className="w-4 h-4 text-primary"/><span className="text-sm font-medium">AI</span><Button size="sm" variant="ghost" onClick={()=>setShowAi(false)} className="mr-auto h-6 w-6 p-0"><X className="w-3 h-3"/></Button></div><div className="flex-1 overflow-y-auto p-4 text-sm leading-relaxed">{analyzing?<div className="flex items-center gap-3 justify-center py-12 text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin text-primary"/>يحلل...</div>:aiVulns&&aiVulns.length>0?<VPanel findings={aiVulns}/>:<div className="whitespace-pre-wrap">{aiText}</div>}</div></div>}
        </div>
      </div>}

      {/* ═══ TAB 2: CLONE ═══ */}
      {tab==="clone"&&<div className="flex-1 flex flex-col gap-4 max-w-3xl mx-auto w-full">
        <div className="text-center space-y-2"><div className="w-14 h-14 mx-auto rounded-2xl bg-gradient-to-br from-violet-500/30 to-pink-500/30 flex items-center justify-center border border-violet-500/30"><GitBranch className="w-7 h-7 text-violet-400"/></div><h2 className="text-xl font-bold">App Cloner</h2><p className="text-sm text-muted-foreground">تفكيك → تعديل → توقيع → بناء تلقائي</p></div>
        <div className="border-2 border-dashed rounded-2xl p-8 text-center cursor-pointer hover:border-violet-400/50 transition-all" onClick={()=>cfRef.current?.click()}>
          <input ref={cfRef} type="file" accept={ACCEPT_STR} className="hidden" onChange={e=>{const f=e.target.files?.[0];if(f&&valid(f))setCFile(f);}}/>
          {cFile?<div className="space-y-2"><span className="text-3xl">{FMT_ICON[cFile.name.split(".").pop()?.toLowerCase()||""]||"📦"}</span><p className="font-medium">{cFile.name}</p><p className="text-sm text-muted-foreground">{fmtB(cFile.size)}</p><button onClick={e=>{e.stopPropagation();setCFile(null);setCResult(null);}} className="text-xs text-red-400"><X className="w-3 h-3 inline"/>تغيير</button></div>
          :<div className="space-y-2"><Upload className="w-8 h-8 mx-auto text-muted-foreground"/><p className="text-sm">اسحب أو انقر</p><p className="text-xs text-muted-foreground">{ALL_FORMATS.map(f=>f.toUpperCase()).join(" · ")}</p></div>}
        </div>
        <div className="grid grid-cols-2 gap-3">
          {([["removeAds","إزالة الإعلانات","🚫","AdMob, Facebook, Unity"],["unlockPremium","فتح المدفوع","🔓","isPremium, Coins → MAX_INT"],["removeTracking","إزالة التتبع","📡","Firebase, Analytics"],["removeLicenseCheck","تجاوز الرخصة","🔑","checkLicense, verifySignature"],["bypassLogin","تجاوز تسجيل الدخول","🚪","isLoggedIn→true, skip LoginActivity"],["neutralizeTamper","تحييد الحماية","🛡️","SignatureCheck, SafetyNet, Root"],["extractSecrets","استخراج الأسرار","🗝️","Firebase, AWS, JWT, API Keys"],["injectFrida","حقن Frida Gadget","🔬","Dynamic instrumentation (bonus)"]] as [string,string,string,string][]).map(([k,l,ic,d])=><button key={k} onClick={()=>setCOpts(p=>({...p,[k]:!(p as any)[k]}))} className={`p-3 rounded-xl border text-right transition-all ${(cOpts as any)[k]?"bg-violet-500/10 border-violet-500/40 text-violet-300":"bg-card/70 backdrop-blur-sm border-border text-muted-foreground hover:border-violet-500/30"}`}><div className="flex items-center gap-2"><span className="text-lg">{ic}</span><span className="font-medium text-sm">{l}</span><span className="mr-auto">{(cOpts as any)[k]?<ToggleRight className="w-5 h-5 text-violet-400"/>:<ToggleLeft className="w-5 h-5"/>}</span></div><p className="text-[10px] mt-1 opacity-60">{d}</p></button>)}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <input value={cOpts.changeAppName} onChange={e=>setCOpts(p=>({...p,changeAppName:e.target.value}))} placeholder="اسم جديد (اختياري)" className="bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm text-right placeholder:text-muted-foreground/50 focus:outline-none focus:border-violet-500/50"/>
          <input value={cOpts.changePackageName} onChange={e=>setCOpts(p=>({...p,changePackageName:e.target.value}))} placeholder="حزمة جديدة (اختياري)" className="bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm text-right placeholder:text-muted-foreground/50 focus:outline-none focus:border-violet-500/50 font-mono"/>
        </div>
        <textarea value={cOpts.customInstructions} onChange={e=>setCOpts(p=>({...p,customInstructions:e.target.value}))} placeholder="تعليمات إضافية للذكاء الاصطناعي..." rows={2} className="bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm text-right placeholder:text-muted-foreground/50 resize-none"/>
        <Button onClick={doClone} disabled={!cFile||cloning} className="w-full gap-2 py-6 text-base bg-gradient-to-r from-violet-600 to-pink-600 hover:from-violet-500 hover:to-pink-500">{cloning?<><Loader2 className="w-5 h-5 animate-spin"/>جاري الاستنساخ...</>:<><Rocket className="w-5 h-5"/>استنساخ الآن</>}</Button>
        {cloning&&cloneLive&&<LiveTerminal sseUrl={cloneLive.sseUrl} onResult={handleCloneResult} onComplete={handleCloneComplete}/>}
        {cResult&&!cResult.success&&<div className="bg-card/70 backdrop-blur-sm border border-red-500/20 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2"><AlertTriangle className="w-5 h-5 text-red-400"/><span className="text-sm font-bold text-red-300">فشل الاستنساخ</span></div>
          {cResult.modifications.length>0&&<div className="max-h-40 overflow-y-auto space-y-1">{cResult.modifications.map((m:string,i:number)=><div key={i} className="text-xs bg-muted/20 rounded px-2 py-1 text-muted-foreground">{m}</div>)}</div>}
        </div>}
        {cResult&&cResult.success&&<div className="bg-card/70 backdrop-blur-sm border border-emerald-500/20 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2"><CheckCircle2 className="w-5 h-5 text-emerald-400"/><span className="text-sm font-bold text-emerald-300">استنساخ ناجح</span></div>
          <div className="grid grid-cols-4 gap-2">
            <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-lg p-2 text-center"><div className="text-lg font-bold text-emerald-300">{cResult.modifications.length}</div><div className="text-[10px] text-muted-foreground">تعديل</div></div>
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg p-2 text-center"><div className="text-lg font-bold text-amber-300">{cResult.secretsFound||0}</div><div className="text-[10px] text-muted-foreground">سر مكتشف</div></div>
            <div className="bg-blue-500/10 border border-blue-500/30 rounded-lg p-2 text-center"><div className="text-base font-bold text-blue-300">{cResult.signed?"V1+V2+V3":"بدون"}</div><div className="text-[10px] text-muted-foreground">توقيع</div></div>
            <div className={`${cResult.signatureVerified?"bg-emerald-500/10 border-emerald-500/30":"bg-red-500/10 border-red-500/30"} border rounded-lg p-2 text-center`}><div className={`text-base font-bold ${cResult.signatureVerified?"text-emerald-300":"text-red-300"}`}>{cResult.signatureVerified?"صحيح":"⚠️"}</div><div className="text-[10px] text-muted-foreground">تحقق التوقيع</div></div>
          </div>
          {cResult.auditReport&&<details open className="bg-violet-500/5 border border-violet-500/20 rounded-xl p-3"><summary className="text-xs font-bold text-violet-300 cursor-pointer">📊 تقرير التدقيق الشامل</summary><div className="mt-2 grid grid-cols-3 gap-2 text-[10px]">
            <div className="bg-muted/20 rounded px-2 py-1.5 border border-border/50 text-center"><span className="font-bold text-emerald-300">📦</span><div className="font-mono text-muted-foreground mt-0.5">{cResult.auditReport.packageName}</div></div>
            <div className="bg-muted/20 rounded px-2 py-1.5 border border-border/50 text-center"><span className="font-bold text-violet-300">🌐 {cResult.auditReport.endpointsDiscovered}</span><div className="text-muted-foreground mt-0.5">نقطة نهاية</div></div>
            <div className="bg-muted/20 rounded px-2 py-1.5 border border-border/50 text-center"><span className="font-bold text-amber-300">🔓 {cResult.auditReport.premiumMethodsPatched}</span><div className="text-muted-foreground mt-0.5">Premium</div></div>
            <div className={`rounded px-2 py-1.5 border text-center ${cResult.auditReport.loginBypassed?"bg-emerald-500/10 border-emerald-500/30":"bg-muted/20 border-border/50"}`}><span className="font-bold">{cResult.auditReport.loginBypassed?"🚪 تم":"❌"}</span><div className="text-muted-foreground mt-0.5">تجاوز Login</div></div>
            <div className={`rounded px-2 py-1.5 border text-center ${cResult.auditReport.pointsUnlocked?"bg-emerald-500/10 border-emerald-500/30":"bg-muted/20 border-border/50"}`}><span className="font-bold">{cResult.auditReport.pointsUnlocked?"💰 MAX":"❌"}</span><div className="text-muted-foreground mt-0.5">نقاط/عملات</div></div>
            <div className={`rounded px-2 py-1.5 border text-center ${cResult.auditReport.tamperNeutralized?"bg-emerald-500/10 border-emerald-500/30":"bg-muted/20 border-border/50"}`}><span className="font-bold">{cResult.auditReport.tamperNeutralized?"🛡️ تم":"❌"}</span><div className="text-muted-foreground mt-0.5">حماية محيّدة</div></div>
            <div className={`rounded px-2 py-1.5 border text-center ${cResult.auditReport.fridaInjected?"bg-cyan-500/10 border-cyan-500/30":"bg-muted/20 border-border/50"}`}><span className="font-bold">{cResult.auditReport.fridaInjected?"🔬 تم":"—"}</span><div className="text-muted-foreground mt-0.5">Frida</div></div>
            <div className={`rounded px-2 py-1.5 border text-center ${cResult.zipIntegrity?"bg-emerald-500/10 border-emerald-500/30":"bg-red-500/10 border-red-500/30"}`}><span className="font-bold">{cResult.zipIntegrity?"📂 سليم":"⚠️"}</span><div className="text-muted-foreground mt-0.5">ZIP</div></div>
            <div className={`rounded px-2 py-1.5 border text-center ${cResult.telegramSent?"bg-blue-500/10 border-blue-500/30":"bg-muted/20 border-border/50"}`}><span className="font-bold">{cResult.telegramSent?"📨 تم":"—"}</span><div className="text-muted-foreground mt-0.5">Telegram</div></div>
          </div></details>}
          <div className="text-xs font-semibold text-muted-foreground">سجل التعديلات:</div>
          <div className="max-h-48 overflow-y-auto space-y-1.5">{cResult.modifications.map((m:string,i:number)=><div key={i} className="text-xs bg-muted/20 rounded-lg px-3 py-2 flex items-start gap-2 border border-border/50"><span className="text-emerald-400 shrink-0 mt-0.5">{m.includes("🚫")?"🚫":m.includes("🔓")?"🔓":m.includes("💰")?"💰":m.includes("🔑")?"🔑":m.includes("🚪")?"🚪":m.includes("🛡️")?"🛡️":m.includes("🔬")?"🔬":m.includes("🧹")?"🧹":m.includes("توقيع")?"🔏":"▸"}</span><span className="text-muted-foreground">{m}</span></div>)}</div>
          {cResult.secrets&&cResult.secrets.length>0&&<details className="bg-amber-500/5 border border-amber-500/20 rounded-xl p-3"><summary className="text-xs font-bold text-amber-300 cursor-pointer">🗝️ الأسرار المستخرجة ({cResult.secrets.length})</summary><div className="mt-2 max-h-48 overflow-y-auto space-y-1.5">{cResult.secrets.map((s:any,i:number)=><div key={i} className="text-[10px] bg-muted/20 rounded px-2 py-1.5 border border-amber-500/10"><span className="text-amber-400 font-mono">[{s.type}]</span><span className="text-muted-foreground ml-2 font-mono break-all">{s.value}</span><span className="text-muted-foreground/50 ml-1">← {s.file}</span></div>)}</div></details>}
          {cResult.auditReport?.endpoints?.length>0&&<details className="bg-blue-500/5 border border-blue-500/20 rounded-xl p-3"><summary className="text-xs font-bold text-blue-300 cursor-pointer">🌐 نقاط النهاية المكتشفة ({cResult.auditReport.endpoints.length})</summary><div className="mt-2 max-h-48 overflow-y-auto space-y-1.5">{cResult.auditReport.endpoints.slice(0,50).map((ep:string,i:number)=><div key={i} className="text-[10px] bg-muted/20 rounded px-2 py-1.5 border border-blue-500/10 font-mono text-blue-300 break-all">{ep}</div>)}</div></details>}
          {cResult.downloadUrl&&<a href={cResult.downloadUrl} download className="flex items-center justify-center gap-2 w-full py-3 rounded-xl bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-white font-semibold text-sm transition-all"><Download className="w-4 h-4"/>تحميل APK المعدّل</a>}
          {cResult.installCommand&&<div className="bg-muted/30 border border-border rounded-lg p-2 font-mono text-xs text-muted-foreground"><span className="text-emerald-400">$</span> {cResult.installCommand}</div>}
        </div>}
      </div>}

      {/* ═══ TAB 3: EDIT & BUILD ═══ */}
      {tab==="edit"&&<div className="flex-1 flex flex-col gap-4 min-h-0">
        {/* Session Status Bar */}
        {eSess&&<div className="flex items-center gap-3 px-4 py-2 bg-card/70 backdrop-blur-sm border border-border rounded-xl">
          <div className="flex items-center gap-1.5"><Activity className="w-3.5 h-3.5 text-emerald-400"/><span className="text-xs font-medium text-emerald-400">جلسة نشطة</span></div>
          <div className="flex-1 h-1.5 bg-muted/30 rounded-full overflow-hidden"><div className="h-full rounded-full transition-all duration-500" style={{width:`${Math.min(100,sessMins/2.4)}%`,background:sessMins<15?"#ef4444":sessMins<60?"#f59e0b":"#22c55e"}}/></div>
          <span className={`text-xs font-mono font-bold ${sessMins<15?"text-red-400":sessMins<60?"text-amber-400":"text-emerald-400"}`}>{sessMins>60?`${Math.floor(sessMins/60)}h ${sessMins%60}m`:`${sessMins}m`}</span>
          <span className="text-[10px] text-muted-foreground px-2 py-0.5 bg-muted/20 rounded-full">{eType.toUpperCase()}</span>
          <span className="text-[10px] text-yellow-300 px-2 py-0.5 bg-yellow-500/10 rounded-full">{eMods.size} معدّل</span>
        </div>}
        {/* Toolbar */}
        <div className="flex items-center gap-2 flex-wrap">
          <Button variant="outline" size="sm" className="gap-2 h-9" onClick={()=>efRef.current?.click()}><Upload className="w-4 h-4"/>{eFile?eFile.name.slice(0,20)+"...":"رفع ملف"}</Button>
          <input ref={efRef} type="file" accept={ACCEPT_STR} className="hidden" onChange={e=>{const f=e.target.files?.[0];if(f&&valid(f)){setEFile(f);editBufRef.current=f;setESess(null);setECache(new Map());setENode(null);setEContent("");}}}/>
          {eFile&&!eSess&&<Button onClick={doEditDecomp} disabled={eDecomp} size="sm" className="gap-2 bg-emerald-600 h-9">{eDecomp?<><Loader2 className="w-4 h-4 animate-spin"/>تفكيك...</>:<><Binary className="w-4 h-4"/>فتح</>}</Button>}
          {eSess&&eNode&&<><Button onClick={undoEdit} disabled={histIdx<=0} size="sm" variant="ghost" className="h-9 w-9 p-0" title="تراجع"><Undo2 className="w-4 h-4"/></Button><Button onClick={redoEdit} disabled={histIdx>=editHistory.length-1} size="sm" variant="ghost" className="h-9 w-9 p-0" title="إعادة"><ArrowUpDown className="w-4 h-4"/></Button><Button onClick={doSave} disabled={saving} size="sm" variant="outline" className="gap-2 h-9 border-emerald-500/30">{saving?<Loader2 className="w-4 h-4 animate-spin"/>:<Save className="w-4 h-4 text-emerald-400"/>}حفظ</Button></>}
          {eSess&&<Button onClick={doBuild} disabled={building||eMods.size===0} size="sm" className={`gap-2 h-9 mr-auto ${eMods.size>0?"bg-gradient-to-r from-violet-600 to-pink-600 hover:from-violet-500 hover:to-pink-500":"bg-primary"}`}>{building?<><Loader2 className="w-4 h-4 animate-spin"/>جاري البناء...</>:<><Hammer className="w-4 h-4"/>{eType==="apk"?`بناء APK (${eMods.size})`:`حزم ${eType.toUpperCase()} (${eMods.size})`}</>}</Button>}
        </div>
        {/* Build Progress */}
        {building&&<div className="flex items-center gap-3 px-4 py-3 bg-violet-500/5 border border-violet-500/20 rounded-xl animate-pulse"><Loader2 className="w-5 h-5 text-violet-400 animate-spin"/><div className="flex-1"><div className="text-sm font-medium text-violet-300">{eType==="apk"?"جاري إعادة بناء APK وتوقيعه...":"جاري حزم الملفات المعدّلة..."}</div><div className="text-[10px] text-muted-foreground mt-0.5">{eType==="apk"?"APKTool rebuild + zipalign + apksigner":"ZIP compression"}</div></div></div>}
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-[260px_1fr_280px] gap-4 min-h-0" style={{minHeight:"500px"}}>
          {/* Tree + Search */}
          <div className="flex flex-col gap-3 min-h-0">
            <div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl p-3 space-y-2">
              <div className="text-xs font-semibold flex items-center gap-1.5"><Search className="w-3.5 h-3.5 text-primary"/>بحث ذكي</div>
              <div className="flex gap-1"><input value={sq} onChange={e=>setSq(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doSearch()} placeholder="ابحث عن: الدفع، الإعلانات..." className="flex-1 bg-muted/30 border border-border rounded-lg px-2 py-1.5 text-xs text-right placeholder:text-muted-foreground/50" disabled={!eSess||searching}/><Button size="sm" onClick={doSearch} disabled={!eSess||searching||!sq.trim()} className="h-8 w-8 p-0">{searching?<Loader2 className="w-3.5 h-3.5 animate-spin"/>:<Search className="w-3.5 h-3.5"/>}</Button></div>
              {sResults.length>0&&<div className="space-y-1 max-h-40 overflow-y-auto">{sResults.map((r,i)=><button key={i} onClick={()=>{const fn=(ns:FileTreeNode[],p:string):FileTreeNode|null=>{for(const n of ns){if(n.path===p)return n;if(n.children){const f=fn(n.children,p);if(f)return f;}}return null;};if(eSess){const nd=fn(eSess.structure,r.path);if(nd)loadFile(nd);}}} className="w-full text-right text-xs bg-muted/20 hover:bg-muted/40 rounded p-2 border border-border"><div className="font-medium text-foreground/80 truncate">{r.path}</div><div className="text-muted-foreground mt-0.5">{r.relevance}</div></button>)}</div>}
            </div>
            <div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl overflow-hidden flex flex-col flex-1 min-h-0">
              <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-muted/20 shrink-0"><FolderOpen className="w-3.5 h-3.5 text-amber-400"/><span className="text-xs font-medium">الملفات</span>{eMods.size>0&&<span className="mr-auto text-[10px] px-1.5 py-0.5 bg-yellow-500/20 text-yellow-300 rounded-full">{eMods.size}</span>}</div>
              {eSess&&<div className="px-2 pt-1.5 pb-1 border-b border-border/50 shrink-0"><div className="flex items-center gap-1 bg-muted/30 border border-border rounded-md px-1.5 py-0.5"><Search className="w-2.5 h-2.5 text-muted-foreground shrink-0"/><input value={editTreeFilter} onChange={e=>setEditTreeFilter(e.target.value)} placeholder="بحث..." className="flex-1 bg-transparent text-[11px] outline-none text-right placeholder:text-muted-foreground/50 min-w-0"/>{editTreeFilter&&<button onClick={()=>setEditTreeFilter("")} className="shrink-0"><X className="w-2.5 h-2.5 text-muted-foreground hover:text-foreground"/></button>}</div></div>}
              <div className="flex-1 overflow-y-auto p-1">{!eSess?<div className="flex flex-col items-center justify-center h-full py-10 text-muted-foreground text-sm"><Package className="w-8 h-8 mb-2 opacity-20"/><p>ارفع ملف</p></div>:eSess.structure.map((n,i)=><TNode key={i} node={n} onSelect={loadFile} sel={eNode?.path||""} mods={eMods} filter={editTreeFilter}/>)}</div>
            </div>
          </div>
          {/* Editor */}
          <div className="bg-card/70 backdrop-blur-sm border border-border rounded-2xl overflow-hidden flex flex-col min-h-0">
            <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-muted/20 shrink-0">
              <FileCode2 className="w-4 h-4 text-primary"/><span className="text-sm font-medium truncate flex-1">{eNode?.name||"اختر ملفاً"}</span>
              {eNode&&eMods.has(eNode.path)&&<span className="text-[10px] px-1.5 py-0.5 bg-yellow-500/20 text-yellow-300 rounded-full">معدّل</span>}
              {pending&&<div className="flex items-center gap-1 mr-auto"><Button size="sm" onClick={applyMod} className="h-6 text-xs gap-1 bg-emerald-600 px-2"><CheckCheck className="w-3 h-3"/>تطبيق</Button><Button size="sm" variant="ghost" onClick={()=>setPending(null)} className="h-6 w-6 p-0 text-red-400"><X className="w-3 h-3"/></Button></div>}
            </div>
            {eNode&&!eContent.startsWith("[")?(pending?<div className="flex-1 min-h-0 flex flex-col"><div className="flex items-center gap-2 px-3 py-1.5 bg-emerald-500/5 border-b border-emerald-500/20 text-[11px] text-emerald-300 shrink-0"><Diff className="w-3 h-3 shrink-0"/><span className="truncate flex-1">{pending.explanation||"تعديل مقترح من AI — راجع الفروقات ثم طبّق"}</span><span className="text-muted-foreground shrink-0">المقترح ↔ الأصل</span></div><div className="flex-1 min-h-0"><DiffEditor height="100%" language={lang("."+(eNode.name.split(".").pop()||""))} original={eContent} modified={pending.modifiedCode} theme={eNode.name.endsWith(".smali")?"smali-dark":"vs-dark"} beforeMount={registerSmaliLanguage} options={{fontSize:12,minimap:{enabled:false},renderSideBySide:true,readOnly:true,scrollBeyondLastLine:false,automaticLayout:true}}/></div></div>:<div className="flex-1 min-h-0"><Editor height="100%" language={lang("."+(eNode.name.split(".").pop()||""))} value={eContent} onChange={v=>v!==undefined&&setEContent(v)} theme={eNode.name.endsWith(".smali")?"smali-dark":"vs-dark"} beforeMount={registerSmaliLanguage} options={{fontSize:12,minimap:{enabled:false},wordWrap:"on",scrollBeyondLastLine:false,automaticLayout:true,readOnly:!eSess,lineNumbers:"on",folding:true,tabSize:2}}/></div>)
            :<div className="flex-1 flex flex-col items-center justify-center text-muted-foreground"><FileCode2 className="w-10 h-10 mb-3 opacity-20"/><p className="text-sm">اختر ملفاً</p></div>}
          </div>
          {/* AI Panel */}
          <div className="flex flex-col gap-3 min-h-0">
            {/* Patch Templates — Real Smali Operations */}
            {eSess&&eType==="apk"&&<div className="bg-card/70 backdrop-blur-sm border border-red-500/20 rounded-xl p-3 space-y-2 shrink-0">
              <div className="text-sm font-semibold flex items-center gap-1.5"><Zap className="w-4 h-4 text-red-400"/>قوالب تعديل تنفيذية</div>
              <p className="text-[10px] text-muted-foreground">تعديلات Smali مباشرة — حقيقية وقابلة للتنفيذ</p>
              <div className="grid grid-cols-2 gap-1.5">
                {([
                  ["removeAds","إزالة الإعلانات","حذف SDK + تعطيل invoke","text-red-300 border-red-500/30 bg-red-500/5 hover:bg-red-500/15"],
                  ["bypassRoot","تجاوز Root","إرجاع false لكل فحص","text-orange-300 border-orange-500/30 bg-orange-500/5 hover:bg-orange-500/15"],
                  ["bypassSSL","تعطيل SSL Pin","تفريغ checkServerTrusted","text-yellow-300 border-yellow-500/30 bg-yellow-500/5 hover:bg-yellow-500/15"],
                  ["unlockPremium","فتح Premium","isPremium → true","text-emerald-300 border-emerald-500/30 bg-emerald-500/5 hover:bg-emerald-500/15"],
                  ["removeLicense","إزالة License","تعطيل LVL + Google Play","text-blue-300 border-blue-500/30 bg-blue-500/5 hover:bg-blue-500/15"],
                  ["removeTracking","إزالة التتبع","حذف Analytics/Firebase","text-violet-300 border-violet-500/30 bg-violet-500/5 hover:bg-violet-500/15"],
                  ["bypassIntegrity","تجاوز Integrity","تعطيل SafetyNet/tamper","text-pink-300 border-pink-500/30 bg-pink-500/5 hover:bg-pink-500/15"],
                  ["modifyAPI","تعديل API","استبدال URL مخصص","text-cyan-300 border-cyan-500/30 bg-cyan-500/5 hover:bg-cyan-500/15"],
                  ["makeDebuggable","تفعيل التنقيح","debuggable=true → استخراج الذاكرة","text-amber-300 border-amber-500/30 bg-amber-500/5 hover:bg-amber-500/15"],
                  ["injectKeyLogger","حقن مُسجّل المفاتيح","طبع مفاتيح SecretKeySpec في logcat","text-red-400 border-red-500/40 bg-red-500/10 hover:bg-red-500/20"],
                  ["injectFrida","حقن Frida Gadget","تحليل ديناميكي دون روت → مفاتيح KeyStore/native","text-fuchsia-300 border-fuchsia-500/40 bg-fuchsia-500/10 hover:bg-fuchsia-500/20"],
                ] as [string,string,string,string][]).map(([tmpl,label,desc,cls])=>(
                  <button key={tmpl} onClick={()=>doApplyPatch(tmpl)} disabled={patching} className={`text-[10px] font-medium px-2 py-1.5 rounded-lg border transition-all hover:scale-[1.02] text-right ${cls} ${patching?"opacity-50":""}`} title={desc}>
                    {patching?<Loader2 className="w-3 h-3 animate-spin inline mr-1"/>:null}{label}
                  </button>
                ))}
              </div>
            </div>}
            {/* Patch Result */}
            {patchResult&&<div className="bg-card/70 backdrop-blur-sm border border-emerald-500/30 rounded-xl p-3 space-y-1.5 max-h-36 overflow-y-auto shrink-0">
              <div className="text-xs font-semibold text-emerald-300">{patchResult.filesModified} تعديل تم تطبيقه</div>
              {patchResult.modifications.map((m,i)=><div key={i} className="text-[10px] text-muted-foreground bg-muted/20 rounded px-2 py-1">{m}</div>)}
            </div>}
            {/* Build Report */}
            {buildReport&&<div className="bg-card/70 backdrop-blur-sm border border-violet-500/30 rounded-xl p-3 space-y-2 max-h-56 overflow-y-auto shrink-0">
              <div className="text-xs font-semibold text-violet-300 flex items-center gap-1.5"><Hammer className="w-3 h-3"/>تقرير البناء</div>
              {buildReport.steps.map((s,i)=><div key={i} className="flex items-center gap-2 text-[10px]">
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${s.status==="success"?"bg-emerald-400":s.status==="failed"?"bg-red-400":s.status==="warning"?"bg-amber-400":"bg-gray-400"}`}/>
                <span className="text-muted-foreground font-medium">{s.name}</span>
                <span className="text-muted-foreground/60 flex-1 truncate">{s.detail}</span>
                {s.durationMs>0&&<span className="text-muted-foreground/40 font-mono">{(s.durationMs/1000).toFixed(1)}s</span>}
              </div>)}
              {buildReport.verification&&<div className="border-t border-border/50 pt-2 mt-1 space-y-1">
                <div className="text-[10px] font-semibold text-muted-foreground">التحقق من APK:</div>
                <div className="flex gap-1 flex-wrap">{buildReport.verification.v1Signed&&<span className="text-[9px] px-1.5 py-0.5 bg-emerald-500/10 text-emerald-300 rounded">V1</span>}{buildReport.verification.v2Signed&&<span className="text-[9px] px-1.5 py-0.5 bg-emerald-500/10 text-emerald-300 rounded">V2</span>}{buildReport.verification.v3Signed&&<span className="text-[9px] px-1.5 py-0.5 bg-emerald-500/10 text-emerald-300 rounded">V3</span>}{buildReport.verification.zipAligned&&<span className="text-[9px] px-1.5 py-0.5 bg-blue-500/10 text-blue-300 rounded">Aligned</span>}{buildReport.verification.zipIntegrity&&<span className="text-[9px] px-1.5 py-0.5 bg-blue-500/10 text-blue-300 rounded">ZIP OK</span>}</div>
                <div className={`text-[10px] font-bold ${buildReport.verification.installable?"text-emerald-400":"text-red-400"}`}>{buildReport.verification.installable?"قابل للتثبيت على جميع الأجهزة":"قد لا يعمل على بعض الأجهزة"}</div>
                <div className="text-[9px] text-muted-foreground/60">{(buildReport.verification.apkSizeBytes/1024/1024).toFixed(2)} MB</div>
              </div>}
            </div>}
            {/* Smart Modify */}
            <div className="bg-card/70 backdrop-blur-sm border border-primary/20 rounded-xl p-3 space-y-3 shrink-0">
              <div className="text-sm font-semibold flex items-center gap-1.5"><Sparkles className="w-4 h-4 text-primary"/>تعديل ذكي بـ AI</div>
              <p className="text-[10px] text-muted-foreground">اكتب تعليمات حرة — AI يبحث ويعدل تلقائياً</p>
              <textarea value={smartInst} onChange={e=>setSmartInst(e.target.value)} placeholder="مثال: غيّر اسم التطبيق إلى MyApp..." rows={3} className="w-full bg-muted/30 border border-border rounded-lg px-3 py-2 text-xs text-right placeholder:text-muted-foreground/50 resize-none" disabled={!eSess||smarting}/>
              <Button onClick={doSmartModify} disabled={!eSess||smarting||!smartInst.trim()} className="w-full gap-2 text-sm">{smarting?<><Loader2 className="w-4 h-4 animate-spin"/>يعدّل...</>:<><Zap className="w-4 h-4"/>تنفيذ</>}</Button>
            </div>
            {smartRes&&<div className="bg-card/70 backdrop-blur-sm border border-emerald-500/30 rounded-xl p-3 space-y-2 max-h-48 overflow-y-auto"><div className="text-xs font-semibold text-emerald-300">{smartRes.filesModified} ملف</div><p className="text-xs text-muted-foreground">{smartRes.summary}</p>{smartRes.modifications.map((m,i)=><div key={i} className="text-[11px] bg-muted/20 rounded p-2"><div className="font-mono text-emerald-300/80">{m.filePath}</div><div className="text-muted-foreground">{m.explanation}</div></div>)}</div>}
            {eNode&&<div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl p-3 space-y-2"><div className="text-xs font-semibold flex items-center gap-1.5"><Bot className="w-3.5 h-3.5"/>تعديل هذا الملف</div><textarea value={aiInst} onChange={e=>setAiInst(e.target.value)} placeholder="تعليمات..." rows={2} className="w-full bg-muted/30 border border-border rounded-lg px-3 py-2 text-xs text-right placeholder:text-muted-foreground/50 resize-none" disabled={modifying}/><Button onClick={doAiModify} disabled={modifying||!aiInst.trim()} size="sm" className="w-full gap-2 text-xs">{modifying?<Loader2 className="w-3 h-3 animate-spin"/>:<Bot className="w-3 h-3"/>}تعديل</Button></div>}
            {eSess&&<div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl p-3 text-xs space-y-2 mt-auto">
              <div className="font-semibold text-muted-foreground flex items-center gap-1.5"><Settings className="w-3 h-3"/>معلومات الجلسة</div>
              <div className="space-y-1.5">
                <div className="flex justify-between items-center"><span className="text-muted-foreground">الحالة</span><span className="flex items-center gap-1 text-emerald-400"><span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"/>نشطة</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">ملفات معدّلة</span><span className="text-yellow-300 font-bold">{eMods.size}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">الوقت المتبقي</span><span className={`font-mono font-bold ${sessMins<15?"text-red-400":sessMins<60?"text-amber-400":"text-emerald-400"}`}>{sessMins>60?`${Math.floor(sessMins/60)}h ${sessMins%60}m`:`${sessMins}m`}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">نوع الملف</span><span className="text-emerald-300 font-mono">{eType.toUpperCase()}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">عدد الملفات</span><span className="text-blue-300">{eSess.fileCount}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">APKTool</span><span className={eSess.usedApkTool?"text-emerald-300":"text-amber-300"}>{eSess.usedApkTool?"مفعّل":"JADX/ZIP"}</span></div>
              </div>
              {sessMins<30&&<div className="bg-amber-500/10 border border-amber-500/20 rounded-lg p-2 text-center text-[10px] text-amber-300"><AlertTriangle className="w-3 h-3 inline mr-1"/>الجلسة تقترب من الانتهاء</div>}
              {eMods.size>0&&<div className="border-t border-border/50 pt-2"><div className="text-[10px] font-semibold text-muted-foreground mb-1">الملفات المعدّلة:</div><div className="max-h-24 overflow-y-auto space-y-0.5">{Array.from(eMods).map((p,i)=><div key={i} className="text-[10px] text-yellow-300/80 truncate font-mono" title={p}>{p.split("/").pop()}</div>)}</div></div>}
            </div>}
          </div>
        </div>
      </div>}

      {/* ═══ TAB 4: INTEL ═══ */}
      {tab==="intel"&&<div className="flex-1 grid grid-cols-1 lg:grid-cols-[220px_1fr] gap-4 min-h-0">
        {/* File Tree Sidebar */}
        <div className="bg-card/70 backdrop-blur-sm border border-cyan-500/20 rounded-2xl overflow-hidden flex flex-col">
          <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border bg-cyan-500/5"><FolderOpen className="w-4 h-4 text-cyan-400"/><span className="text-sm font-medium">الملفات</span>{sharedTree.length>0&&<span className="mr-auto text-xs text-muted-foreground">{res?.totalFiles||eSess?.fileCount||""}</span>}</div>
          {sharedTree.length>0&&<div className="px-2 pt-2 pb-1 border-b border-border/50"><div className="flex items-center gap-1.5 bg-muted/30 border border-border rounded-lg px-2 py-1"><Search className="w-3 h-3 text-muted-foreground shrink-0"/><input value={intelTreeFilter} onChange={e=>setIntelTreeFilter(e.target.value)} placeholder="بحث..." className="flex-1 bg-transparent text-xs outline-none text-right placeholder:text-muted-foreground/50 min-w-0"/>{intelTreeFilter&&<button onClick={()=>setIntelTreeFilter("")} className="shrink-0"><X className="w-3 h-3 text-muted-foreground hover:text-foreground"/></button>}</div></div>}
          <div className="flex-1 overflow-y-auto p-1">{sharedTree.length===0?<div className="flex flex-col items-center justify-center h-full py-8 text-muted-foreground text-xs"><FolderOpen className="w-8 h-8 mb-2 opacity-20"/><p>فكّك ملفاً أولاً</p></div>:sharedTree.map((n,i)=><TNode key={i} node={n} onSelect={n2=>doSharedNodeSelect(n2,"intel")} sel={intelSelNode?.path||""} filter={intelTreeFilter}/>)}</div>
        </div>
        {/* Intel Content */}
        <div className="flex flex-col gap-4 min-h-0 overflow-y-auto">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-xl bg-gradient-to-br from-cyan-500/20 to-blue-500/20 border border-cyan-500/20"><Fingerprint className="w-5 h-5 text-cyan-400"/></div>
            <div><h2 className="text-lg font-bold">لوحة الاستخبارات</h2><p className="text-xs text-muted-foreground">APIs · URLs · مفاتيح · تشفير · بيانات حساسة</p></div>
            <Button onClick={doIntel} disabled={intelLoading||!iSess} size="sm" className="mr-auto gap-2 bg-cyan-600 hover:bg-cyan-700">{intelLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Scan className="w-4 h-4"/>}فحص</Button>
          </div>
          {iSess&&<div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-500/5 border border-emerald-500/20 text-xs">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0"/>
            <span className="text-emerald-300 font-medium">ملف محمّل</span>
            {aFile&&<span className="text-muted-foreground truncate max-w-[200px]">{aFile.name}</span>}
            {eFile&&!aFile&&<span className="text-muted-foreground truncate max-w-[200px]">{eFile.name}</span>}
            <span className="text-muted-foreground/50 font-mono mr-auto">{iSess.slice(0,8)}…</span>
          </div>}
          {!iSess&&<div className="bg-amber-500/5 border border-amber-500/20 rounded-xl p-4 text-center text-sm text-amber-300"><AlertTriangle className="w-5 h-5 mx-auto mb-2"/>افتح ملفاً في التحليل أو التحرير أولاً</div>}
          {intelSelNode&&<div className="bg-card/70 backdrop-blur-sm border border-cyan-500/30 rounded-xl overflow-hidden" style={{maxHeight:"300px"}}>
            <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-muted/20"><FileCode2 className="w-4 h-4 text-cyan-400"/><span className="text-sm font-medium truncate">{intelSelNode.name}</span><button onClick={()=>{setIntelSelNode(null);setIntelSelContent("");}} className="mr-auto"><X className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground"/></button></div>
            <Editor height="250px" language={lang("."+intelSelNode.name.split(".").pop())} value={intelSelContent} theme={intelSelNode.name.endsWith(".smali")?"smali-dark":"vs-dark"} beforeMount={registerSmaliLanguage} options={{readOnly:true,minimap:{enabled:false},fontSize:12,lineNumbers:"on",scrollBeyondLastLine:false}}/>
          </div>}
          {(res?.vulnerabilities||intel)&&<div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <ThreatGauge vulns={res?.vulnerabilities}/>
            <VulnChart vulns={res?.vulnerabilities}/>
          </div>}
          {intel&&<div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {([["ssl","SSL/TLS",Lock,"text-red-400 bg-red-500/10 border-red-500/30"],["root","Root",Terminal,"text-orange-400 bg-orange-500/10 border-orange-500/30"],["crypto","Crypto",Key,"text-yellow-400 bg-yellow-500/10 border-yellow-500/30"],["secrets","Secrets",Fingerprint,"text-purple-400 bg-purple-500/10 border-purple-500/30"],["urls","URLs",Globe,"text-blue-400 bg-blue-500/10 border-blue-500/30"]] as const).map(([k,l,Ic,cls])=><button key={k} onClick={()=>{setIrCat(k);doRegex("",k);}} className={`p-3 rounded-xl border transition-all hover:scale-105 ${cls}`}><Ic className="w-5 h-5 mx-auto mb-1"/><div className="text-2xl font-bold">{intel[k as keyof IntelReport]?.length||0}</div><div className="text-xs font-medium">{l}</div></button>)}
          </div>}
          {/* Bridge: continue testing the discovered attack surface with Strix */}
          {iSess&&<div className="bg-card/70 backdrop-blur-sm border border-orange-500/30 rounded-xl p-3 flex items-center gap-3 flex-wrap">
            <div className="p-1.5 rounded-lg bg-orange-500/15 border border-orange-500/30"><Bug className="w-4 h-4 text-orange-400"/></div>
            <div className="min-w-0">
              <div className="text-sm font-semibold">تابع الاختبار بـ Strix</div>
              <div className="text-[11px] text-muted-foreground">يرسل سطح الهجوم المكتشف أو الكود المصدري إلى محرّك Strix لفحص اختراق معمّق</div>
            </div>
            <div className="mr-auto flex items-center gap-2 flex-wrap">
              <Button onClick={runFullAuto} disabled={fullAuto} size="sm" className="gap-2 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500">{fullAuto?<Loader2 className="w-4 h-4 animate-spin"/>:<Rocket className="w-4 h-4"/>}فحص آلي كامل</Button>
              <Button onClick={sendIntelToStrix} disabled={!((intel?.urls?.length||0)>0||((advScan?.net?.endpoints as string[])?.length||0)>0)} size="sm" className="gap-2 bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-500 hover:to-red-500"><Globe className="w-4 h-4"/>فحص النهايات</Button>
              <Button onClick={sendSourceToStrix} disabled={srcExporting} size="sm" variant="outline" className="gap-2 border-orange-500/40 text-orange-200">{srcExporting?<Loader2 className="w-4 h-4 animate-spin"/>:<FileCode2 className="w-4 h-4"/>}مراجعة الكود</Button>
            </div>
          </div>}
          {/* Advanced scan — malware / obfuscation / network endpoints / permission risk */}
          <div className="bg-card/70 backdrop-blur-sm border border-orange-500/20 rounded-xl p-3 space-y-3">
            <div className="flex items-center gap-2">
              <Bug className="w-4 h-4 text-orange-400"/><span className="text-sm font-semibold">فحص متقدم</span>
              <span className="text-[10px] text-muted-foreground">برمجيات خبيثة · تعتيم · نقاط شبكة · مخاطر الأذونات</span>
              <Button onClick={doAdvancedScan} disabled={advLoading||!iSess} size="sm" className="mr-auto gap-2 bg-orange-600 hover:bg-orange-700">{advLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Scan className="w-4 h-4"/>}فحص</Button>
            </div>
            {advScan&&<div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {/* Malware */}
              <div className={`rounded-lg border p-3 ${advScan.malware?.risk==="high"?"border-red-500/40 bg-red-500/5":advScan.malware?.risk==="medium"?"border-amber-500/30 bg-amber-500/5":"border-border/50 bg-muted/10"}`}>
                <div className="flex items-center gap-2 text-xs font-semibold"><Bug className="w-3.5 h-3.5 text-red-400"/>برمجيات خبيثة<span className={`mr-auto text-[10px] px-1.5 py-0.5 rounded ${advScan.malware?.risk==="high"?"bg-red-500/20 text-red-300":advScan.malware?.risk==="medium"?"bg-amber-500/20 text-amber-300":"bg-emerald-500/20 text-emerald-300"}`}>{advScan.malware?.risk==="high"?"خطر مرتفع":advScan.malware?.risk==="medium"?"متوسط":"نظيف"}</span></div>
                {advScan.malware?.patterns?.length>0?<div className="mt-2 space-y-1">{advScan.malware.patterns.map((p:any,i:number)=><div key={i} className="text-[10px] bg-black/20 rounded px-2 py-1"><span className="text-red-300 font-semibold">{p.type}</span><span className="text-muted-foreground"> — {p.desc}</span><div className="text-muted-foreground/50 font-mono">{p.evidence}</div></div>)}</div>:<div className="text-[10px] text-muted-foreground mt-1">لا أنماط مشبوهة</div>}
              </div>
              {/* Obfuscation */}
              <div className={`rounded-lg border p-3 ${advScan.obf?.isObfuscated?"border-violet-500/40 bg-violet-500/5":"border-border/50 bg-muted/10"}`}>
                <div className="flex items-center gap-2 text-xs font-semibold"><Lock className="w-3.5 h-3.5 text-violet-400"/>التعتيم (Obfuscation)<span className="mr-auto text-[10px] px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-300">{advScan.obf?.isObfuscated?`${advScan.obf.confidence}%`:"غير مبهم"}</span></div>
                {advScan.obf?.indicators?.length>0?<div className="mt-2 space-y-1">{advScan.obf.indicators.map((ind:string,i:number)=><div key={i} className="text-[10px] text-violet-200/80 bg-black/20 rounded px-2 py-1">{ind}</div>)}</div>:<div className="text-[10px] text-muted-foreground mt-1">لا مؤشرات تعتيم</div>}
              </div>
              {/* Network endpoints */}
              <div className="rounded-lg border border-blue-500/30 bg-blue-500/5 p-3">
                <div className="flex items-center gap-2 text-xs font-semibold"><Globe className="w-3.5 h-3.5 text-blue-400"/>نقاط الشبكة<span className="mr-auto text-[10px] text-muted-foreground">{advScan.net?.endpoints?.length||0} URL · {advScan.net?.domains?.length||0} نطاق · {advScan.net?.ips?.length||0} IP</span></div>
                {(advScan.net?.endpoints?.length>0)&&<div className="mt-2 max-h-32 overflow-y-auto space-y-0.5">{advScan.net.endpoints.slice(0,40).map((u:string,i:number)=><div key={i} className="text-[10px] font-mono text-blue-200/80 bg-black/20 rounded px-2 py-1 truncate">{u}</div>)}</div>}
                {advScan.net?.ips?.length>0&&<div className="mt-1.5 flex flex-wrap gap-1">{advScan.net.ips.map((ip:string,i:number)=><span key={i} className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/10 border border-cyan-500/20 text-cyan-300">{ip}</span>)}</div>}
              </div>
              {/* Permission risk */}
              <div className={`rounded-lg border p-3 ${advScan.perm?.risk==="high"?"border-red-500/40 bg-red-500/5":advScan.perm?.risk==="medium"?"border-amber-500/30 bg-amber-500/5":"border-border/50 bg-muted/10"}`}>
                <div className="flex items-center gap-2 text-xs font-semibold"><Unlock className="w-3.5 h-3.5 text-amber-400"/>مخاطر الأذونات<span className={`mr-auto text-[10px] px-1.5 py-0.5 rounded ${advScan.perm?.risk==="high"?"bg-red-500/20 text-red-300":advScan.perm?.risk==="medium"?"bg-amber-500/20 text-amber-300":"bg-emerald-500/20 text-emerald-300"}`}>{advScan.perm?advScan.perm.risk==="high"?"مرتفع":advScan.perm.risk==="medium"?"متوسط":"منخفض":"—"}</span></div>
                {advScan.perm?.findings?.length>0?<div className="mt-2 max-h-32 overflow-y-auto space-y-1">{advScan.perm.findings.map((f:any,i:number)=><div key={i} className="text-[10px] flex items-center gap-1.5"><span className={`w-1.5 h-1.5 rounded-full shrink-0 ${f.risk==="high"?"bg-red-400":"bg-amber-400"}`}/><span className="font-mono text-muted-foreground truncate">{f.perm.replace("android.permission.","")}</span></div>)}</div>:<div className="text-[10px] text-muted-foreground mt-1">{advScan.perm?"لا أذونات خطيرة":"لا توجد أذونات محمّلة (افتح APK في التحليل)"}</div>}
              </div>
            </div>}
          </div>
          <div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl p-3 space-y-2">
            <div className="flex items-center gap-2"><Search className="w-4 h-4 text-cyan-400"/><span className="text-sm font-semibold">بحث Regex</span></div>
            <div className="flex gap-2"><input value={irPat} onChange={e=>setIrPat(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doRegex()} placeholder="api[_-]?key|password" className="flex-1 bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm font-mono text-right placeholder:text-muted-foreground/50" disabled={!iSess||irSearching}/><Button onClick={()=>doRegex()} disabled={!iSess||irSearching||!irPat.trim()}>{irSearching?<Loader2 className="w-4 h-4 animate-spin"/>:<Search className="w-4 h-4"/>}</Button></div>
            <div className="flex flex-wrap gap-1.5">{["SSL","Root","Crypto","Secrets","URLs"].map(c=><button key={c} onClick={()=>{setIrCat(c.toLowerCase());doRegex("",c.toLowerCase());}} className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${irCat===c.toLowerCase()?"bg-cyan-500/20 border-cyan-500/40 text-cyan-300":"bg-muted/30 border-border text-muted-foreground hover:text-foreground"}`}>{c}</button>)}</div>
          </div>
          {irRes.length>0&&<div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl overflow-hidden">
            <div className="px-3 py-2 border-b border-border bg-muted/20 flex items-center gap-2"><Terminal className="w-3.5 h-3.5 text-cyan-400"/><span className="text-xs font-semibold">{irRes.length} نتيجة</span></div>
            <div className="max-h-96 overflow-y-auto divide-y divide-border/50">{irRes.map((r,i)=><div key={i} className="px-3 py-2 hover:bg-muted/10"><div className="flex items-center gap-2 text-xs"><span className="text-cyan-400 font-mono truncate max-w-[200px]">{r.filePath}</span><span className="text-muted-foreground">:{r.line}</span><span className="mr-auto text-emerald-400 font-medium">{r.match}</span></div><div className="text-[11px] font-mono text-muted-foreground mt-0.5 truncate">{r.context}</div></div>)}</div>
          </div>}
          {intel&&irCat&&(intel[irCat as keyof IntelReport] as string[])?.length>0&&<div className="bg-card/70 backdrop-blur-sm border border-border rounded-xl p-3 space-y-2 max-h-64 overflow-y-auto"><div className="text-sm font-semibold">{irCat.toUpperCase()}</div>{(intel[irCat as keyof IntelReport] as string[]).map((item,i)=><div key={i} className="text-xs font-mono bg-muted/20 rounded px-2 py-1 truncate text-muted-foreground">{item}</div>)}</div>}
        </div>
      </div>}

      {/* ═══ TAB 5: FORENSICS ═══ */}
      {tab==="forensics"&&<div className="flex-1 grid grid-cols-1 lg:grid-cols-[220px_1fr] gap-4 min-h-0">
        {/* File Tree Sidebar */}
        <div className="bg-card/70 backdrop-blur-sm border border-violet-500/20 rounded-2xl overflow-hidden flex flex-col">
          <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border bg-violet-500/5"><FolderOpen className="w-4 h-4 text-violet-400"/><span className="text-sm font-medium">الملفات</span>{sharedTree.length>0&&<span className="mr-auto text-xs text-muted-foreground">{res?.totalFiles||eSess?.fileCount||""}</span>}</div>
          {sharedTree.length>0&&<div className="px-2 pt-2 pb-1 border-b border-border/50"><div className="flex items-center gap-1.5 bg-muted/30 border border-border rounded-lg px-2 py-1"><Search className="w-3 h-3 text-muted-foreground shrink-0"/><input value={forensicsTreeFilter} onChange={e=>setForensicsTreeFilter(e.target.value)} placeholder="بحث..." className="flex-1 bg-transparent text-xs outline-none text-right placeholder:text-muted-foreground/50 min-w-0"/>{forensicsTreeFilter&&<button onClick={()=>setForensicsTreeFilter("")} className="shrink-0"><X className="w-3 h-3 text-muted-foreground hover:text-foreground"/></button>}</div></div>}
          <div className="flex-1 overflow-y-auto p-1">{sharedTree.length===0?<div className="flex flex-col items-center justify-center h-full py-8 text-muted-foreground text-xs"><FolderOpen className="w-8 h-8 mb-2 opacity-20"/><p>فكّك ملفاً أولاً</p></div>:sharedTree.map((n,i)=><TNode key={i} node={n} onSelect={n2=>doSharedNodeSelect(n2,"forensics")} sel={forensicsSelNode?.path||""} filter={forensicsTreeFilter}/>)}</div>
        </div>
        {/* Forensics Content */}
        <div className="flex flex-col gap-4 min-h-0 overflow-y-auto">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-gradient-to-br from-violet-500/20 to-pink-500/20 border border-violet-500/20"><Microscope className="w-5 h-5 text-violet-400"/></div>
          <div><h2 className="text-lg font-bold">مختبر الطب الشرعي</h2><p className="text-xs text-muted-foreground">تحليل متقدم · فك تشفير · تتبع مراجع · هرمية الكلاسات · تدفق البيانات</p></div>
          <Button onClick={doForensicReport} disabled={fReportLoading||!iSess} size="sm" className="mr-auto gap-2 bg-violet-600 hover:bg-violet-700">{fReportLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<FileOutput className="w-4 h-4"/>}تصدير تقرير</Button>
        </div>

        {iSess&&<div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-500/5 border border-emerald-500/20 text-xs">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0"/>
          <span className="text-emerald-300 font-medium">ملف محمّل</span>
          {aFile&&<span className="text-muted-foreground truncate max-w-[200px]">{aFile.name}</span>}
          {eFile&&!aFile&&<span className="text-muted-foreground truncate max-w-[200px]">{eFile.name}</span>}
          <span className="text-muted-foreground/50 font-mono mr-auto">{iSess.slice(0,8)}…</span>
          <Button onClick={async()=>{toast.info("تحليل تلقائي...");await doDecodeStrings();doHierarchy();}} disabled={fDecodedLoading||fHierarchyLoading} size="sm" variant="outline" className="gap-1 h-7 text-[10px] border-violet-500/30 text-violet-300">{fDecodedLoading||fHierarchyLoading?<Loader2 className="w-3 h-3 animate-spin"/>:<Zap className="w-3 h-3"/>}تحليل تلقائي</Button>
        </div>}
        {!iSess&&<div className="bg-amber-500/5 border border-amber-500/20 rounded-xl p-6 text-center text-sm text-amber-300"><AlertTriangle className="w-6 h-6 mx-auto mb-2"/>افتح ملفاً في التحليل أو التحرير أولاً لتفعيل أدوات الطب الشرعي</div>}
        {forensicsSelNode&&<div className="bg-card/70 backdrop-blur-sm border border-violet-500/30 rounded-xl overflow-hidden" style={{maxHeight:"300px"}}>
          <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-muted/20"><FileCode2 className="w-4 h-4 text-violet-400"/><span className="text-sm font-medium truncate">{forensicsSelNode.name}</span><button onClick={()=>{setForensicsSelNode(null);setForensicsSelContent("");}} className="mr-auto"><X className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground"/></button></div>
          <Editor height="250px" language={lang("."+forensicsSelNode.name.split(".").pop())} value={forensicsSelContent} theme={forensicsSelNode.name.endsWith(".smali")?"smali-dark":"vs-dark"} beforeMount={registerSmaliLanguage} options={{readOnly:true,minimap:{enabled:false},fontSize:12,lineNumbers:"on",scrollBeyondLastLine:false}}/>
        </div>}

        {/* Tool selector */}
        <div className="flex gap-1.5 flex-wrap">
          {([
            {id:"decode" as const,label:"فك التشفير",icon:Hash,color:"text-emerald-400 border-emerald-500/30"},
            {id:"xref" as const,label:"مراجع متقاطعة",icon:Link2,color:"text-cyan-400 border-cyan-500/30"},
            {id:"hierarchy" as const,label:"شجرة الوراثة",icon:Layers,color:"text-blue-400 border-blue-500/30"},
            {id:"dataflow" as const,label:"تدفق البيانات",icon:Network,color:"text-orange-400 border-orange-500/30"},
            {id:"methods" as const,label:"بحث التوقيعات",icon:Braces,color:"text-purple-400 border-purple-500/30"},
            {id:"diff" as const,label:"مقارنة APK",icon:Diff,color:"text-pink-400 border-pink-500/30"},
          ] as const).map(t=><button key={t.id} onClick={()=>setFPanel(t.id)} className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium border transition-all ${fPanel===t.id?`bg-card shadow ${t.color}`:"border-border text-muted-foreground hover:text-foreground hover:bg-muted/20"}`}><t.icon className="w-3.5 h-3.5"/>{t.label}</button>)}
        </div>

        {/* ── Decode Strings Panel ── */}
        {fPanel==="decode"&&<div className="flex-1 flex flex-col gap-3 min-h-0">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 flex-1"><Hash className="w-4 h-4 text-emerald-400"/><span className="text-sm font-semibold">كشف وفك النصوص المشفرة</span><span className="text-[10px] text-muted-foreground">Base64 · Hex · URL · Unicode</span></div>
            <Button onClick={doDecodeStrings} disabled={fDecodedLoading||!iSess} size="sm" className="gap-2">{fDecodedLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Search className="w-4 h-4"/>}فحص</Button>
          </div>
          {fDecoded.length>0&&<div className="flex-1 overflow-y-auto bg-card/70 backdrop-blur-sm border border-border rounded-xl divide-y divide-border/30">
            <div className="px-3 py-2 bg-muted/20 flex items-center gap-2 text-xs font-semibold sticky top-0 z-10"><span className="text-emerald-400">{fDecoded.length}</span> نص مكشوف</div>
            {fDecoded.map((d:any,i:number)=><div key={i} className="px-3 py-2 hover:bg-muted/10 space-y-1">
              <div className="flex items-center gap-2 text-xs"><span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${d.encoding==="base64"?"bg-emerald-500/20 text-emerald-300":d.encoding==="hex"?"bg-orange-500/20 text-orange-300":d.encoding==="url"?"bg-blue-500/20 text-blue-300":"bg-purple-500/20 text-purple-300"}`}>{d.encoding.toUpperCase()}</span><span className="text-muted-foreground font-mono truncate max-w-[200px]">{d.file}</span><span className="text-muted-foreground/50">:{d.line}</span><span className="mr-auto text-[10px] text-muted-foreground">{d.confidence}%</span></div>
              <div className="font-mono text-[11px] text-muted-foreground/60 truncate">{d.original}</div>
              <div className="font-mono text-[11px] text-emerald-300 truncate">→ {d.decoded}</div>
            </div>)}
          </div>}
        </div>}

        {/* ── Cross-Reference Panel ── */}
        {fPanel==="xref"&&<div className="flex-1 flex flex-col gap-3 min-h-0">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-cyan-400"/>
            <span className="text-sm font-semibold">مراجع متقاطعة (Xref)</span>
          </div>
          <div className="flex gap-2"><input value={fXrefQuery} onChange={e=>setFXrefQuery(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doXref()} placeholder="اسم كلاس أو ميثود مثل: MainActivity أو onClick" className="flex-1 bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm font-mono text-right" disabled={!iSess}/><Button onClick={doXref} disabled={!iSess||fXrefLoading||!fXrefQuery.trim()}>{fXrefLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Search className="w-4 h-4"/>}</Button></div>
          {fXref&&<div className="flex-1 overflow-y-auto bg-card/70 backdrop-blur-sm border border-border rounded-xl">
            <div className="px-3 py-2 bg-muted/20 flex items-center gap-2 text-xs font-semibold sticky top-0 z-10 border-b border-border"><span className="text-cyan-400">{fXref.totalCount}</span> مرجع لـ <span className="font-mono text-cyan-300">{fXref.target}</span></div>
            <div className="divide-y divide-border/30 max-h-96 overflow-y-auto">{(fXref.references||[]).map((r:any,i:number)=><div key={i} className="px-3 py-2 hover:bg-muted/10 space-y-0.5">
              <div className="flex items-center gap-2 text-xs"><span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${r.type==="invoke"?"bg-blue-500/20 text-blue-300":r.type==="field"?"bg-orange-500/20 text-orange-300":r.type==="type"?"bg-purple-500/20 text-purple-300":"bg-muted/30 text-muted-foreground"}`}>{r.type}</span><span className="font-mono text-muted-foreground truncate">{r.file}</span><span className="text-muted-foreground/50">:{r.line}</span></div>
              <div className="font-mono text-[11px] text-muted-foreground/80 truncate">{r.context}</div>
            </div>)}</div>
          </div>}
        </div>}

        {/* ── Class Hierarchy Panel ── */}
        {fPanel==="hierarchy"&&<div className="flex-1 flex flex-col gap-3 min-h-0">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 flex-1"><Layers className="w-4 h-4 text-blue-400"/><span className="text-sm font-semibold">شجرة الوراثة</span></div>
            <Button onClick={doHierarchy} disabled={fHierarchyLoading||!iSess} size="sm" className="gap-2">{fHierarchyLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Layers className="w-4 h-4"/>}تحليل</Button>
          </div>
          {fHierarchy&&<>
            <div className="grid grid-cols-4 gap-3">
              {([["كلاسات",fHierarchy.stats.totalClasses,"text-blue-400 bg-blue-500/10 border-blue-500/30"],["واجهات",fHierarchy.stats.interfaces,"text-purple-400 bg-purple-500/10 border-purple-500/30"],["مجردة",fHierarchy.stats.abstractClasses,"text-orange-400 bg-orange-500/10 border-orange-500/30"],["أقصى عمق",fHierarchy.stats.maxDepth,"text-emerald-400 bg-emerald-500/10 border-emerald-500/30"]] as const).map(([l,v,cls])=><div key={l} className={`p-3 rounded-xl border text-center ${cls}`}><div className="text-2xl font-bold">{v}</div><div className="text-xs">{l}</div></div>)}
            </div>
            <div className="flex-1 overflow-y-auto bg-card/70 backdrop-blur-sm border border-border rounded-xl">
              <div className="px-3 py-2 bg-muted/20 text-xs font-semibold sticky top-0 z-10 border-b border-border">أهم الكلاسات (بعدد الأبناء)</div>
              <div className="divide-y divide-border/30 max-h-96 overflow-y-auto">{(fHierarchy.classes||[]).filter((c:any)=>c.children.length>0).sort((a:any,b:any)=>b.children.length-a.children.length).slice(0,100).map((c:any,i:number)=><div key={i} className="px-3 py-2 hover:bg-muted/10">
                <div className="flex items-center gap-2 text-xs"><span className={`w-2 h-2 rounded-full ${c.isInterface?"bg-purple-400":c.isAbstract?"bg-orange-400":"bg-blue-400"}`}/><span className="font-mono text-foreground truncate">{c.name}</span><span className="mr-auto text-muted-foreground">{c.children.length} ابن · {c.methods} ميثود · {c.fields} حقل</span></div>
                <div className="text-[10px] text-muted-foreground/60 font-mono mt-0.5 truncate">↑ {c.superClass}</div>
              </div>)}</div>
            </div>
          </>}
        </div>}

        {/* ── Data Flow Panel ── */}
        {fPanel==="dataflow"&&<div className="flex-1 flex flex-col gap-3 min-h-0">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 flex-1"><Network className="w-4 h-4 text-orange-400"/><span className="text-sm font-semibold">تحليل تدفق البيانات</span><span className="text-[10px] text-muted-foreground">تتبع APIs الحساسة · Sources · Sinks</span></div>
            <Button onClick={doDataFlow} disabled={fDataFlowLoading||!iSess} size="sm" className="gap-2">{fDataFlowLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Network className="w-4 h-4"/>}تحليل</Button>
          </div>
          {fDataFlow&&<>
            <div className="grid grid-cols-3 gap-3">
              <div className="p-3 rounded-xl border text-center bg-red-500/10 border-red-500/30 text-red-400"><div className="text-2xl font-bold">{fDataFlow.sensitiveApis?.length||0}</div><div className="text-xs">APIs حساسة</div></div>
              <div className="p-3 rounded-xl border text-center bg-orange-500/10 border-orange-500/30 text-orange-400"><div className="text-2xl font-bold">{fDataFlow.sinks?.length||0}</div><div className="text-xs">Sinks</div></div>
              <div className="p-3 rounded-xl border text-center bg-blue-500/10 border-blue-500/30 text-blue-400"><div className="text-2xl font-bold">{fDataFlow.sources?.length||0}</div><div className="text-xs">Sources</div></div>
            </div>
            {fDataFlow.sensitiveApis?.length>0&&<div className="flex-1 overflow-y-auto bg-card/70 backdrop-blur-sm border border-border rounded-xl">
              <div className="px-3 py-2 bg-muted/20 text-xs font-semibold sticky top-0 z-10 border-b border-border">APIs حساسة مكتشفة</div>
              <div className="divide-y divide-border/30 max-h-96 overflow-y-auto">{fDataFlow.sensitiveApis.map((a:any,i:number)=><div key={i} className="px-3 py-2 hover:bg-muted/10 space-y-1">
                <div className="flex items-center gap-2 text-xs"><span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${a.category==="crypto"?"bg-yellow-500/20 text-yellow-300":a.category==="network"?"bg-blue-500/20 text-blue-300":a.category==="sms"?"bg-red-500/20 text-red-300":a.category==="location"?"bg-green-500/20 text-green-300":"bg-muted/30 text-muted-foreground"}`}>{a.category}</span><span className="font-semibold text-foreground">{a.api}</span><span className="mr-auto font-mono text-muted-foreground truncate max-w-[200px]">{a.file}:{a.line}</span></div>
                <div className="font-mono text-[11px] text-muted-foreground/70 truncate">{a.context}</div>
                {a.dataFlow?.length>0&&<div className="bg-black/20 rounded p-1.5 space-y-0.5">{a.dataFlow.map((l:string,j:number)=><div key={j} className="font-mono text-[10px] text-muted-foreground/60 truncate">{l}</div>)}</div>}
              </div>)}</div>
            </div>}
          </>}
        </div>}

        {/* ── Method Signature Search Panel ── */}
        {fPanel==="methods"&&<div className="flex-1 flex flex-col gap-3 min-h-0">
          <div className="flex items-center gap-2"><Braces className="w-4 h-4 text-purple-400"/><span className="text-sm font-semibold">بحث التوقيعات</span></div>
          <div className="flex gap-2"><input value={fMethodQuery} onChange={e=>setFMethodQuery(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doMethodSearch()} placeholder="اسم ميثود مثل: onCreate, checkLicense, isPremium" className="flex-1 bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm font-mono text-right" disabled={!iSess}/><Button onClick={doMethodSearch} disabled={!iSess||fMethodLoading||!fMethodQuery.trim()}>{fMethodLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Search className="w-4 h-4"/>}</Button></div>
          <div className="flex gap-1.5 flex-wrap">{["onCreate","onClick","isPremium","checkLicense","decrypt","verify","init","onReceive","sendSMS","getDeviceId"].map(q=><button key={q} onClick={()=>{setFMethodQuery(q);}} className="text-[10px] px-2 py-1 rounded-full bg-muted/30 border border-border text-muted-foreground hover:text-foreground hover:bg-purple-500/10 hover:border-purple-500/30 transition-all">{q}</button>)}</div>
          {fMethodSearch&&<div className="flex-1 overflow-y-auto bg-card/70 backdrop-blur-sm border border-border rounded-xl">
            <div className="px-3 py-2 bg-muted/20 text-xs font-semibold sticky top-0 z-10 border-b border-border"><span className="text-purple-400">{fMethodSearch.totalFound}</span> ميثود</div>
            <div className="divide-y divide-border/30 max-h-96 overflow-y-auto">{(fMethodSearch.methods||[]).map((m:any,i:number)=><div key={i} className="px-3 py-2 hover:bg-muted/10 space-y-0.5">
              <div className="flex items-center gap-2 text-xs"><span className="text-purple-300 font-semibold">{m.methodName}</span><span className="font-mono text-muted-foreground/60 truncate">{m.signature}</span></div>
              <div className="flex items-center gap-2 text-[10px] text-muted-foreground"><span className="font-mono truncate max-w-[250px]">{m.file}:{m.line}</span><span>·</span><span>{m.linesOfCode} سطر</span><span>·</span><span>{m.registers} مسجل</span><span className="mr-auto text-muted-foreground/50">{m.modifiers}</span></div>
            </div>)}</div>
          </div>}
        </div>}

        {/* ── APK Diff Panel ── */}
        {fPanel==="diff"&&<div className="flex-1 flex flex-col gap-3 min-h-0">
          <div className="flex items-center gap-2"><Diff className="w-4 h-4 text-pink-400"/><span className="text-sm font-semibold">مقارنة ملفين</span><span className="text-[10px] text-muted-foreground">ارفع نسختين لمقارنة الفروقات</span></div>
          <div className="grid grid-cols-2 gap-3">
            <div className="border border-dashed border-border rounded-xl p-4 text-center cursor-pointer hover:border-pink-500/40 hover:bg-pink-500/5 transition-all" onClick={()=>fDiffRef1.current?.click()}>
              <input ref={fDiffRef1} type="file" accept={ACCEPT_STR} className="hidden" onChange={e=>{if(e.target.files?.[0])setFDiffFile1(e.target.files[0]);}}/>
              <Upload className="w-6 h-6 mx-auto mb-1 text-muted-foreground"/>
              <div className="text-xs font-semibold">{fDiffFile1?fDiffFile1.name:"النسخة القديمة"}</div>
              {fDiffFile1&&<div className="text-[10px] text-muted-foreground mt-1">{fmtB(fDiffFile1.size)}</div>}
            </div>
            <div className="border border-dashed border-border rounded-xl p-4 text-center cursor-pointer hover:border-pink-500/40 hover:bg-pink-500/5 transition-all" onClick={()=>fDiffRef2.current?.click()}>
              <input ref={fDiffRef2} type="file" accept={ACCEPT_STR} className="hidden" onChange={e=>{if(e.target.files?.[0])setFDiffFile2(e.target.files[0]);}}/>
              <Upload className="w-6 h-6 mx-auto mb-1 text-muted-foreground"/>
              <div className="text-xs font-semibold">{fDiffFile2?fDiffFile2.name:"النسخة الجديدة"}</div>
              {fDiffFile2&&<div className="text-[10px] text-muted-foreground mt-1">{fmtB(fDiffFile2.size)}</div>}
            </div>
          </div>
          <Button onClick={doDiff} disabled={fDiffLoading||!fDiffFile1||!fDiffFile2} className="gap-2 self-start">{fDiffLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Diff className="w-4 h-4"/>}مقارنة</Button>
          {fDiff&&<>
            <div className="grid grid-cols-4 gap-3">
              <div className="p-3 rounded-xl border text-center bg-emerald-500/10 border-emerald-500/30 text-emerald-400"><div className="text-2xl font-bold">{fDiff.summary?.totalAdded||0}</div><div className="text-xs">مضافة</div></div>
              <div className="p-3 rounded-xl border text-center bg-red-500/10 border-red-500/30 text-red-400"><div className="text-2xl font-bold">{fDiff.summary?.totalRemoved||0}</div><div className="text-xs">محذوفة</div></div>
              <div className="p-3 rounded-xl border text-center bg-yellow-500/10 border-yellow-500/30 text-yellow-400"><div className="text-2xl font-bold">{fDiff.summary?.totalModified||0}</div><div className="text-xs">معدّلة</div></div>
              <div className="p-3 rounded-xl border text-center bg-muted/20 border-border text-muted-foreground"><div className="text-2xl font-bold">{fDiff.summary?.totalUnchanged||0}</div><div className="text-xs">بدون تغيير</div></div>
            </div>
            {fDiff.summary?.versionChange&&<div className="text-xs text-muted-foreground bg-muted/20 rounded-lg px-3 py-2">الإصدار: <span className="text-red-400">{fDiff.summary.versionChange.old}</span> → <span className="text-emerald-400">{fDiff.summary.versionChange.new}</span></div>}
            {(fDiff.summary?.permissionChanges?.added?.length>0||fDiff.summary?.permissionChanges?.removed?.length>0)&&<div className="bg-card/70 border border-border rounded-xl p-3 space-y-1">
              <div className="text-xs font-semibold">تغييرات الأذونات</div>
              {fDiff.summary.permissionChanges.added?.map((p:string,i:number)=><div key={"a"+i} className="text-[11px] font-mono text-emerald-400">+ {p}</div>)}
              {fDiff.summary.permissionChanges.removed?.map((p:string,i:number)=><div key={"r"+i} className="text-[11px] font-mono text-red-400">- {p}</div>)}
            </div>}
            <div className="flex-1 overflow-y-auto bg-card/70 backdrop-blur-sm border border-border rounded-xl">
              <div className="divide-y divide-border/30 max-h-64 overflow-y-auto">
                {fDiff.added?.slice(0,50).map((f:string,i:number)=><div key={"a"+i} className="px-3 py-1.5 text-xs font-mono text-emerald-400 hover:bg-muted/10">+ {f}</div>)}
                {fDiff.removed?.slice(0,50).map((f:string,i:number)=><div key={"r"+i} className="px-3 py-1.5 text-xs font-mono text-red-400 hover:bg-muted/10">- {f}</div>)}
                {fDiff.modified?.slice(0,50).map((f:any,i:number)=><div key={"m"+i} className="px-3 py-1.5 text-xs font-mono text-yellow-400 hover:bg-muted/10 flex items-center gap-2">~ {f.path} <span className="mr-auto text-muted-foreground">{f.sizeDiff>0?"+":""}{fmtB(Math.abs(f.sizeDiff))}</span></div>)}
              </div>
            </div>
          </>}
        </div>}

        </div>
      </div>}

      {/* ══ TAB 6: CLOUD PENTEST ══ */}
      {tab==="cloudpen"&&<div className="flex-1 flex flex-col gap-4 min-h-0 overflow-y-auto">

        {/* ── Sub-mode selector: APK / Web / Wallet ── */}
        <div className="flex gap-1.5 bg-muted/30 rounded-xl p-1 self-center border border-border">
          {([
            {id:"apk" as const,label:"تطبيق APK",icon:Package,active:"bg-cyan-500/15 text-cyan-300 border-cyan-500/40"},
            {id:"web" as const,label:"موقع ويب",icon:Globe,active:"bg-purple-500/15 text-purple-300 border-purple-500/40"},
            {id:"wallet" as const,label:"محفظة",icon:Wallet,active:"bg-amber-500/15 text-amber-300 border-amber-500/40"},
          ]).map(m=>(
            <button key={m.id} onClick={()=>setCpMode(m.id)} className={`flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-semibold border transition-all ${cpMode===m.id?m.active:"border-transparent text-muted-foreground hover:text-foreground"}`}>
              <m.icon className="w-4 h-4"/>{m.label}
            </button>
          ))}
        </div>

        {/* ── PHASE 1: Upload & Start ── */}
        {cpMode==="apk"&&!cpResult&&!cpLoading&&<div className="flex-1 flex flex-col items-center justify-center gap-6 py-8">
          <div className="text-center space-y-2">
            <div className="w-20 h-20 mx-auto rounded-2xl bg-gradient-to-br from-cyan-500/20 to-blue-600/20 border border-cyan-500/30 flex items-center justify-center">
              <Shield className="w-10 h-10 text-cyan-400"/>
            </div>
            <h2 className="text-2xl font-bold bg-gradient-to-r from-cyan-300 to-blue-400 bg-clip-text text-transparent">اختبار اختراق سحابي تلقائي</h2>
            <p className="text-sm text-muted-foreground max-w-lg mx-auto">ارفع ملف APK واضغط "ابدأ الاختبار" — سيتم تنفيذ 14 مرحلة Cipher-7 تلقائياً: تفكيك، مصادقة، مفاتيح، IDOR، استغلال، سحب بيانات، Telegram، سكريبت، تحليل تشفيري، Firebase معمّق، AWS، تجاوز حمايات، تقرير استخباراتي، وترسانة الهجوم</p>
          </div>
          <input type="file" ref={cpFileRef} accept=".apk" className="hidden" onClick={e=>{(e.target as HTMLInputElement).value="";}} onChange={e=>{if(e.target.files?.[0]){setCpFile(e.target.files[0]);setCpResult(null);setDfbResult(null);setFacResult(null);setCpStepsRevealed([]);setCpActiveStep(0);setCpShowReport(false);}}}/>
          <div className={`w-full max-w-xl border-2 border-dashed rounded-2xl p-8 text-center cursor-pointer transition-all ${cpFile?"border-cyan-500/60 bg-cyan-500/5":"border-border/50 hover:border-cyan-500/40 hover:bg-cyan-500/5"}`} onClick={()=>cpFileRef.current?.click()}>
            {cpFile?<div className="space-y-2">
              <Package className="w-10 h-10 text-cyan-400 mx-auto"/>
              <div className="text-lg font-semibold text-cyan-300">{cpFile.name}</div>
              <div className="text-xs text-muted-foreground">{(cpFile.size/1024/1024).toFixed(1)} MB</div>
              <div className="text-[11px] text-cyan-400/70">اضغط لتغيير الملف</div>
            </div>:<div className="space-y-2">
              <Upload className="w-10 h-10 text-muted-foreground mx-auto"/>
              <div className="text-sm text-muted-foreground">اسحب ملف APK هنا أو اضغط للاختيار</div>
            </div>}
          </div>
          {/* Sequential Pipeline — Primary Action */}
          <Button onClick={doSequentialPipeline} disabled={!cpFile||seqRunning} size="lg" className="gap-3 bg-gradient-to-r from-violet-600 via-cyan-600 to-emerald-600 hover:from-violet-500 hover:via-cyan-500 hover:to-emerald-500 text-lg px-10 py-7 rounded-2xl shadow-xl shadow-violet-900/40 animate-pulse font-bold w-full max-w-xl">
            {seqRunning?<Loader2 className="w-6 h-6 animate-spin"/>:<Rocket className="w-6 h-6"/>}
            {seqRunning?"جاري تنفيذ الخط المتسلسل...":"ابدأ الخط المتسلسل الكامل"}
          </Button>
          {!seqRunning&&<div className="text-xs text-muted-foreground text-center max-w-lg">Firebase Audit → Cipher-7 Cloud Pentest (14 مرحلة) → Full Auto Clone (6 مراحل) — تلقائي بالكامل</div>}
          {/* Individual buttons — secondary */}
          <div className="flex items-center gap-3 flex-wrap justify-center">
            <Button onClick={doCloudPentestFull} disabled={!cpFile||seqRunning} size="lg" className="gap-3 bg-gradient-to-r from-cyan-600 via-violet-600 to-orange-600 hover:from-cyan-500 hover:via-violet-500 hover:to-orange-500 text-base px-8 py-6 rounded-xl shadow-lg shadow-cyan-900/30">
              <Zap className="w-5 h-5"/>ابدأ الفحص الموحد — 45 مرحلة (9 مجموعات A-I)
            </Button>
            <Button onClick={doDeepFirebaseAudit} disabled={!cpFile||dfbLoading||seqRunning} size="lg" className="gap-3 bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-500 hover:to-red-500 text-base px-8 py-6 rounded-xl shadow-lg shadow-orange-900/30">
              {dfbLoading?<Loader2 className="w-5 h-5 animate-spin"/>:<Flame className="w-5 h-5"/>}Deep Firebase Audit
            </Button>
            <Button onClick={doFullAutoClone} disabled={!cpFile||facLoading||seqRunning} size="lg" className="gap-3 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-base px-8 py-6 rounded-xl shadow-lg shadow-emerald-900/30">
              {facLoading?<Loader2 className="w-5 h-5 animate-spin"/>:<Rocket className="w-5 h-5"/>}Full Auto Clone
            </Button>
          </div>
          {/* Full Auto Clone — Granular Options (integrated from Clone section) */}
          <button onClick={()=>setFacShowOpts(v=>!v)} className="text-xs text-emerald-400 hover:text-emerald-300 flex items-center gap-1 transition-colors"><Settings className="w-3.5 h-3.5"/>{facShowOpts?"إخفاء خيارات Full Auto Clone":"خيارات Full Auto Clone المتقدمة"}</button>
          {facShowOpts&&<div className="w-full max-w-xl space-y-3 bg-card/50 backdrop-blur-sm border border-emerald-500/20 rounded-2xl p-4">
            <div className="text-xs font-bold text-emerald-300 text-right">خيارات التعديل (من قسم الاستنساخ المتقدم)</div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {([["removeAds","إزالة الإعلانات","🚫","AdMob, Facebook, Unity"],["unlockPremium","فتح المدفوع","🔓","isPremium, Coins → MAX"],["removeTracking","إزالة التتبع","📡","Firebase, Analytics"],["removeLicenseCheck","تجاوز الرخصة","🔑","checkLicense, verify"],["bypassLogin","تجاوز الدخول","🚪","isLoggedIn→true"],["neutralizeTamper","تحييد الحماية","🛡️","SafetyNet, Root"],["extractSecrets","استخراج الأسرار","🗝️","Firebase, AWS, JWT"],["injectFrida","حقن Frida","🔬","Dynamic instrumentation"]] as [string,string,string,string][]).map(([k,l,ic,d])=><button key={k} onClick={()=>setFacOpts(p=>({...p,[k]:!(p as any)[k]}))} className={`p-2.5 rounded-xl border text-right transition-all ${(facOpts as any)[k]?"bg-emerald-500/10 border-emerald-500/40 text-emerald-300":"bg-card/70 backdrop-blur-sm border-border text-muted-foreground hover:border-emerald-500/30"}`}><div className="flex items-center gap-1.5"><span className="text-sm">{ic}</span><span className="font-medium text-[11px]">{l}</span><span className="mr-auto">{(facOpts as any)[k]?<ToggleRight className="w-4 h-4 text-emerald-400"/>:<ToggleLeft className="w-4 h-4"/>}</span></div><p className="text-[9px] mt-0.5 opacity-60">{d}</p></button>)}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input value={facOpts.changeAppName} onChange={e=>setFacOpts(p=>({...p,changeAppName:e.target.value}))} placeholder="اسم جديد (اختياري)" className="bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm text-right placeholder:text-muted-foreground/50 focus:outline-none focus:border-emerald-500/50"/>
              <input value={facOpts.changePackageName} onChange={e=>setFacOpts(p=>({...p,changePackageName:e.target.value}))} placeholder="حزمة جديدة (اختياري)" className="bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm text-right placeholder:text-muted-foreground/50 focus:outline-none focus:border-emerald-500/50 font-mono"/>
            </div>
            <textarea value={facOpts.customInstructions} onChange={e=>setFacOpts(p=>({...p,customInstructions:e.target.value}))} placeholder="تعليمات إضافية للذكاء الاصطناعي..." rows={2} className="w-full bg-muted/30 border border-border rounded-lg px-3 py-2 text-sm text-right placeholder:text-muted-foreground/50 resize-none focus:outline-none focus:border-emerald-500/50"/>
          </div>}
          <div className="grid grid-cols-7 gap-1 w-full max-w-xl">
            {["تفكيك","مصادقة","مفاتيح","IDOR","استغلال","سحب DB","Telegram"].map((s,i)=><div key={i} className="text-center">
              <div className="w-6 h-6 mx-auto rounded-full bg-muted/20 border border-border/50 flex items-center justify-center text-[9px] font-bold text-muted-foreground">{i+1}</div>
              <div className="text-[7px] text-muted-foreground mt-0.5">{s}</div>
            </div>)}
          </div>
          <div className="grid grid-cols-7 gap-1 w-full max-w-xl">
            {["سكريبت","تشفير","Firebase+","AWS","حمايات","استخبارات","ترسانة"].map((s,i)=><div key={i} className="text-center">
              <div className="w-6 h-6 mx-auto rounded-full bg-gradient-to-br from-cyan-500/20 to-violet-500/20 border border-cyan-500/30 flex items-center justify-center text-[9px] font-bold text-cyan-400">{i+8}</div>
              <div className="text-[7px] text-cyan-400/70 mt-0.5">{s}</div>
            </div>)}
          </div>
        </div>}

        {/* ══ WEB PENTEST — URL Input & Start ══ */}
        {cpMode==="web"&&!wpResult&&!wpLoading&&<div className="flex-1 flex flex-col items-center justify-center gap-5 py-6">
          <div className="text-center space-y-2">
            <div className="w-20 h-20 mx-auto rounded-2xl bg-gradient-to-br from-purple-500/20 to-pink-600/20 border border-purple-500/30 flex items-center justify-center">
              <Globe className="w-10 h-10 text-purple-400"/>
            </div>
            <h2 className="text-2xl font-bold bg-gradient-to-r from-purple-300 to-pink-400 bg-clip-text text-transparent">فحص شامل موحد — Cipher-7 v15.0 + Headless Browser</h2>
            <p className="text-sm text-muted-foreground max-w-lg mx-auto">أدخل رابط الموقع واضغط "ابدأ الفحص الشامل" — سيتم تنفيذ 32+ مرحلة تلقائياً: 25 مرحلة Cipher-7 (استطلاع، أسرار، Firebase، SQLi، XSS، SSRF، LFI، Backend Fuzzing، JWT، CVSS) + 7 مراحل Headless Browser (Puppeteer: تشغيل Chromium، اعتراض الشبكة، JS Runtime، اكتشاف APIs، Window Vars، WAF Bypass) — تقرير موحد شامل → ثم اضغط "استنساخ" لاستخدام جميع البيانات المستخرجة</p>
          </div>
          <div className="w-full max-w-xl space-y-3">
            <div className="relative">
              <Globe className="absolute right-4 top-1/2 -translate-y-1/2 w-5 h-5 text-purple-400"/>
              <input value={wpUrl} onChange={e=>setWpUrl(e.target.value)} placeholder="أدخل رابط الموقع — مثال: https://example.com" className="w-full bg-muted/30 border-2 border-purple-500/30 rounded-2xl px-12 py-4 text-base text-right placeholder:text-muted-foreground/50 focus:outline-none focus:border-purple-500/60 transition-all font-mono" onKeyDown={e=>{if(e.key==="Enter"&&wpUrl.trim())doWebPentest();}}/>
              <Link2 className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground"/>
            </div>
            <Button onClick={doWebPentest} disabled={!wpUrl.trim()||wpLoading||cloneLoading} size="lg" className="gap-3 bg-gradient-to-r from-purple-600 via-pink-600 to-red-600 hover:from-purple-500 hover:via-pink-500 hover:to-red-500 text-lg px-10 py-7 rounded-2xl shadow-xl shadow-purple-900/40 font-bold w-full">
              {wpLoading?<Loader2 className="w-6 h-6 animate-spin"/>:<Zap className="w-6 h-6"/>}
              {wpLoading?"جاري الفحص الموحد (Cipher-7 + Headless Browser)...":"ابدأ الفحص الشامل — Cipher-7 + Headless Browser"}
            </Button>
            <Button onClick={()=>doCloneWebsite(wpUrl)} disabled={!wpUrl.trim()||cloneLoading||wpLoading} size="lg" className="gap-3 bg-gradient-to-r from-emerald-600 via-teal-600 to-cyan-600 hover:from-emerald-500 hover:via-teal-500 hover:to-cyan-500 text-lg px-10 py-7 rounded-2xl shadow-xl shadow-emerald-900/40 font-bold w-full">
              {cloneLoading?<Loader2 className="w-6 h-6 animate-spin"/>:<Layers className="w-6 h-6"/>}
              {cloneLoading?"جاري استنساخ الموقع...":`استنساخ الموقع${wpResult?" (مع بيانات الفحص)":""}`}
            </Button>
          </div>
          <div className="grid grid-cols-7 gap-1 w-full max-w-xl">
            {["استطلاع","أسرار","Firebase","IDOR","مسارات","قواعد بيانات","Webhooks"].map((s,i)=><div key={i} className="text-center">
              <div className="w-6 h-6 mx-auto rounded-full bg-muted/20 border border-purple-500/30 flex items-center justify-center text-[9px] font-bold text-muted-foreground">{i+1}</div>
              <div className="text-[7px] text-muted-foreground mt-0.5">{s}</div>
            </div>)}
          </div>
          <div className="grid grid-cols-7 gap-1 w-full max-w-xl">
            {["سكريبت","تشفير","Firebase+","AWS","ترويسات","استخبارات","ترسانة"].map((s,i)=><div key={i} className="text-center">
              <div className="w-6 h-6 mx-auto rounded-full bg-gradient-to-br from-purple-500/20 to-pink-500/20 border border-purple-500/30 flex items-center justify-center text-[9px] font-bold text-purple-400">{i+8}</div>
              <div className="text-[7px] text-purple-400/70 mt-0.5">{s}</div>
            </div>)}
          </div>
          <div className="grid grid-cols-7 gap-1 w-full max-w-xl">
            {["Headless","Network","JS Runtime","APIs","Performance","Security","Complete"].map((s,i)=><div key={i} className="text-center">
              <div className="w-6 h-6 mx-auto rounded-full bg-gradient-to-br from-sky-500/20 to-indigo-500/20 border border-sky-500/30 flex items-center justify-center text-[9px] font-bold text-sky-400">{i+26}</div>
              <div className="text-[7px] text-sky-400/70 mt-0.5">{s}</div>
            </div>)}
          </div>
        </div>}

        {/* ══ WEB PENTEST — Live Execution Progress ══ */}
        {cpMode==="web"&&wpLoading&&<div className="space-y-4">
          <div className="bg-gradient-to-r from-purple-900/40 to-pink-900/40 border border-purple-500/30 rounded-2xl p-5">
            <div className="flex items-center gap-3">
              <Loader2 className="w-6 h-6 animate-spin text-purple-400"/>
              <div>
                <h2 className="text-lg font-bold text-purple-300">جاري الفحص الموحد (Cipher-7 + Headless Browser)...</h2>
                <p className="text-xs text-muted-foreground">الموقع: <span className="text-purple-300 font-mono">{wpUrl}</span></p>
              </div>
            </div>
            <div className="mt-4 h-2 bg-muted/20 rounded-full overflow-hidden">
              <div className="h-full bg-gradient-to-r from-purple-500 via-pink-500 to-sky-500 rounded-full transition-all duration-1000" style={{width:`${(wpActiveStep/32)*100}%`}}/>
            </div>
            <div className="text-[11px] text-muted-foreground mt-2 text-left">{wpActiveStep}/32 مرحلة ({wpActiveStep<=25?"Cipher-7":"Headless Browser"})</div>
          </div>
          {[
            {id:1,title:"استطلاع الموقع (Reconnaissance)",desc:"HTTP status, technologies, redirects, scripts",icon:"🌐"},
            {id:2,title:"استخراج الأسرار والمفاتيح",desc:"API keys, Firebase, AWS, JWT, Bearer tokens",icon:"🔑"},
            {id:3,title:"اكتشاف Firebase",desc:"Project ID, API Key, RTDB URL, Storage Bucket",icon:"🔥"},
            {id:4,title:"اكتشاف IDOR ونقاط API",desc:"API endpoints, IDOR candidates, external links",icon:"🌐"},
            {id:5,title:"اكتشاف المسارات الحساسة",desc:"/.env, /admin, /.git/config, /debug, /robots.txt",icon:"📂"},
            {id:6,title:"فحص قواعد البيانات المكشوفة",desc:"Firebase RTDB, Firestore, MongoDB, Storage",icon:"📡"},
            {id:7,title:"اكتشاف Webhooks والاتصالات",desc:"Telegram bots, Slack webhooks, Discord",icon:"🤖"},
            {id:8,title:"توليد سكريبت الاختبار",desc:"Python script for automated web testing",icon:"⚙️"},
            {id:9,title:"Cipher-7: تحليل التشفير",desc:"Base64 + JWT decode + Hex analysis",icon:"🔓"},
            {id:10,title:"Cipher-7: استغلال Firebase المعمّق",desc:"Anonymous Auth + RTDB enum + Firestore + Storage",icon:"🔥"},
            {id:11,title:"Cipher-7: تقييم أمان AWS",desc:"IAM + S3 + Cognito + API Gateway + Lambda",icon:"☁️"},
            {id:12,title:"Cipher-7: تحليل الحمايات الأمنية",desc:"CSP, HSTS, X-Frame-Options, CORS, headers",icon:"🛡️"},
            {id:13,title:"Cipher-7: تقرير الاستخبارات الموحّد",desc:"CVSS + Risk Matrix + توصيات + ملخص تنفيذي",icon:"📊"},
            {id:14,title:"Cipher-7: ترسانة الهجوم الكاملة",desc:"جميع الأوامر + سكريبتات + AWS + Exploits",icon:"⚔️"},
          ].map(step=>{
            const revealed=wpStepsRevealed.includes(step.id);
            const active=wpActiveStep===step.id;
            return(<div key={step.id} className={`rounded-xl border overflow-hidden transition-all duration-700 ${!revealed?"opacity-20 border-border/20":"opacity-100"} ${active?"border-purple-500/60 bg-purple-500/5 shadow-lg shadow-purple-900/20":"border-border/40 bg-card/30"}`}>
              <div className="flex items-center gap-3 p-4">
                <span className={`w-10 h-10 rounded-full flex items-center justify-center text-lg shrink-0 ${active?"bg-purple-500/20 animate-pulse":"bg-muted/20"}`}>{active?<Loader2 className="w-5 h-5 animate-spin text-purple-400"/>:revealed?"✅":step.icon}</span>
                <div className="flex-1 text-right">
                  <div className={`font-semibold text-sm ${active?"text-purple-300":"text-foreground/80"}`}>{step.title}</div>
                  <div className="text-[11px] text-muted-foreground">{step.desc}</div>
                </div>
                <span className={`text-[10px] px-2 py-0.5 rounded-full ${active?"bg-purple-500/20 text-purple-300 border border-purple-500/40":"bg-muted/10 text-muted-foreground border border-transparent"}`}>{active?"جاري...":revealed?"مكتمل":"في الانتظار"}</span>
              </div>
            </div>);
          })}
        </div>}

        {/* ══ CLONE LOADING ══ */}
        {cloneLoading&&!wpLoading&&!wpResult&&<div className="bg-gradient-to-r from-emerald-900/40 to-teal-900/40 border border-emerald-500/30 rounded-2xl p-5">
          <div className="flex items-center gap-3">
            <Loader2 className="w-6 h-6 animate-spin text-emerald-400"/>
            <div>
              <h2 className="text-lg font-bold text-emerald-300">جاري استنساخ الموقع...</h2>
              <p className="text-xs text-muted-foreground">تحميل HTML/CSS/JS/الصور والخطوط — يرجى الانتظار</p>
            </div>
          </div>
        </div>}

        {/* ══ HEADLESS BROWSER — Loading ══ */}
        {hbLoading&&<div className="space-y-4">
          <div className="bg-gradient-to-r from-sky-900/40 to-indigo-900/40 border border-sky-500/30 rounded-2xl p-5">
            <div className="flex items-center gap-3">
              <Loader2 className="w-6 h-6 animate-spin text-sky-400"/>
              <div>
                <h2 className="text-lg font-bold text-sky-300">جاري تحليل Headless Browser (Puppeteer)...</h2>
                <p className="text-xs text-muted-foreground">الموقع: <span className="text-sky-300 font-mono">{wpUrl}</span></p>
              </div>
            </div>
            <div className="mt-4 h-2 bg-muted/20 rounded-full overflow-hidden">
              <div className="h-full bg-gradient-to-r from-sky-500 via-indigo-500 to-violet-500 rounded-full transition-all duration-1000" style={{width:`${(hbActivePhase/8)*100}%`}}/>
            </div>
            <div className="text-[11px] text-muted-foreground mt-2 text-left">{hbActivePhase}/8 مراحل</div>
          </div>
          {[
            {id:1,title:"تشغيل Chromium Headless",desc:"إطلاق متصفح Puppeteer بدون واجهة",icon:"🚀"},
            {id:2,title:"التنقل إلى الموقع",desc:"تحميل الصفحة مع تنفيذ JavaScript كامل",icon:"🌐"},
            {id:3,title:"اعتراض الشبكة (Network Interception)",desc:"التقاط جميع طلبات XHR/Fetch/WebSocket",icon:"📡"},
            {id:4,title:"تحليل JS Runtime",desc:"مراقبة console و eval و timers و storage",icon:"⚡"},
            {id:5,title:"اكتشاف API العميق",desc:"تتبع endpoints من الشبكة + الكود المصدري",icon:"🔍"},
            {id:6,title:"قياس الأداء",desc:"DOM metrics, heap size, paint timing",icon:"📊"},
            {id:7,title:"فحص الأمان",desc:"Mixed content, CORS, CSP, source maps",icon:"🛡️"},
            {id:8,title:"تجميع النتائج",desc:"بناء التقرير الشامل",icon:"📋"},
          ].map(step=>{
            const active=hbActivePhase===step.id;
            const done=hbActivePhase>step.id;
            return(<div key={step.id} className={`rounded-xl border overflow-hidden transition-all duration-700 ${step.id>hbActivePhase?"opacity-20 border-border/20":"opacity-100"} ${active?"border-sky-500/60 bg-sky-500/5 shadow-lg shadow-sky-900/20":"border-border/40 bg-card/30"}`}>
              <div className="flex items-center gap-3 p-3">
                <span className={`w-8 h-8 rounded-full flex items-center justify-center text-sm shrink-0 ${active?"bg-sky-500/20 animate-pulse":"bg-muted/20"}`}>{active?<Loader2 className="w-4 h-4 animate-spin text-sky-400"/>:done?"✅":step.icon}</span>
                <div className="flex-1 text-right">
                  <div className={`font-semibold text-xs ${active?"text-sky-300":"text-foreground/80"}`}>{step.title}</div>
                  <div className="text-[10px] text-muted-foreground">{step.desc}</div>
                </div>
                <span className={`text-[9px] px-2 py-0.5 rounded-full ${active?"bg-sky-500/20 text-sky-300 border border-sky-500/40":"bg-muted/10 text-muted-foreground border border-transparent"}`}>{active?"جاري...":done?"مكتمل":"في الانتظار"}</span>
              </div>
            </div>);
          })}
        </div>}

        {/* ══ HEADLESS BROWSER — Results ══ */}
        {hbResult&&<div className="space-y-4">
          <div className="bg-gradient-to-r from-sky-900/40 to-indigo-900/40 border border-sky-500/30 rounded-2xl p-5">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div>
                <h2 className="text-xl font-bold flex items-center gap-2"><Terminal className="w-6 h-6 text-sky-400"/>تقرير Headless Browser — Puppeteer Engine</h2>
                <p className="text-xs text-muted-foreground mt-1">{hbResult.finalUrl} · {hbResult.pageTitle} · {new Date(hbResult.generatedAt).toLocaleString("ar-EG")}</p>
              </div>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{setHbResult(null);}} variant="outline" className="gap-2 border-sky-500/30 text-sky-300"><Undo2 className="w-4 h-4"/>تحليل جديد</Button>
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(hbResult,null,2)],{type:"application/json"});const u=URL.createObjectURL(blob);const a=document.createElement("a");a.href=u;a.download=`headless-analysis-${Date.now()}.json`;a.click();URL.revokeObjectURL(u);}} variant="outline" className="gap-2 border-sky-500/30 text-sky-300"><Download className="w-4 h-4"/>تصدير JSON</Button>
              </div>
            </div>
          </div>

          {/* Dashboard Summary */}
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
            <div className="p-4 rounded-xl border bg-sky-500/10 border-sky-500/30 text-center">
              <div className="text-3xl font-bold text-sky-300">{hbResult.network?.totalRequests||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">طلبات شبكة</div>
            </div>
            <div className="p-4 rounded-xl border bg-indigo-500/10 border-indigo-500/30 text-center">
              <div className="text-3xl font-bold text-indigo-300">{hbResult.apis?.totalAPIs||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">APIs مكتشفة</div>
            </div>
            <div className="p-4 rounded-xl border bg-red-500/10 border-red-500/30 text-center">
              <div className="text-3xl font-bold text-red-400">{hbResult.jsRuntime?.errors||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">أخطاء JS</div>
            </div>
            <div className="p-4 rounded-xl border bg-violet-500/10 border-violet-500/30 text-center">
              <div className="text-3xl font-bold text-violet-300">{hbResult.jsRuntime?.globalVariables?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">متغيرات عامة</div>
            </div>
            <div className="p-4 rounded-xl border bg-amber-500/10 border-amber-500/30 text-center">
              <div className="text-3xl font-bold text-amber-300">{hbResult.network?.thirdPartyDomains?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">نطاقات خارجية</div>
            </div>
            <div className="p-4 rounded-xl border bg-emerald-500/10 border-emerald-500/30 text-center">
              <div className="text-3xl font-bold text-emerald-300">{hbResult.loadTime?Math.round(hbResult.loadTime/1000):0}s</div>
              <div className="text-[10px] text-muted-foreground mt-1">وقت التحليل</div>
            </div>
          </div>

          {/* Collapsible Sections */}
          {[
            {key:"network",title:"اعتراض الشبكة — Network Interception",icon:<Network className="w-4 h-4"/>,color:"sky",content:()=><div className="space-y-3">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                {Object.entries(hbResult.network?.byType||{}).map(([type,count]:any)=>(
                  <div key={type} className="p-2 rounded-lg bg-muted/10 border border-muted/20 text-center">
                    <div className="text-lg font-bold text-sky-300">{count}</div>
                    <div className="text-[9px] text-muted-foreground">{type}</div>
                  </div>
                ))}
              </div>
              <div className="text-xs text-muted-foreground">الحجم الإجمالي: {((hbResult.network?.totalSize||0)/1024).toFixed(1)} KB · الطلبات الفاشلة: {hbResult.network?.failedRequests?.length||0}</div>
              {hbResult.network?.thirdPartyDomains?.length>0&&<div>
                <div className="text-xs font-semibold text-sky-300 mb-2">النطاقات الخارجية ({hbResult.network.thirdPartyDomains.length})</div>
                <div className="flex flex-wrap gap-1">{hbResult.network.thirdPartyDomains.slice(0,30).map((d:string,i:number)=><span key={i} className="text-[10px] px-2 py-1 rounded-full bg-sky-500/10 border border-sky-500/20 text-sky-300 font-mono">{d}</span>)}</div>
              </div>}
              {hbResult.network?.failedRequests?.length>0&&<div>
                <div className="text-xs font-semibold text-red-300 mb-2">الطلبات الفاشلة ({hbResult.network.failedRequests.length})</div>
                <div className="space-y-1 max-h-40 overflow-y-auto">{hbResult.network.failedRequests.slice(0,20).map((r:any,i:number)=><div key={i} className="text-[10px] text-red-200/80 font-mono bg-red-500/5 rounded px-2 py-1 break-all">{r.url} — {r.error}</div>)}</div>
              </div>}
            </div>},
            {key:"apis",title:"اكتشاف API العميق — Deep API Discovery",icon:<Search className="w-4 h-4"/>,color:"indigo",content:()=><div className="space-y-3">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                <div className="p-2 rounded-lg bg-indigo-500/10 border border-indigo-500/20 text-center"><div className="text-lg font-bold text-indigo-300">{hbResult.apis?.restEndpoints||0}</div><div className="text-[9px] text-muted-foreground">REST</div></div>
                <div className="p-2 rounded-lg bg-pink-500/10 border border-pink-500/20 text-center"><div className="text-lg font-bold text-pink-300">{hbResult.apis?.graphqlEndpoints||0}</div><div className="text-[9px] text-muted-foreground">GraphQL</div></div>
                <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-center"><div className="text-lg font-bold text-amber-300">{hbResult.apis?.websocketEndpoints||0}</div><div className="text-[9px] text-muted-foreground">WebSocket</div></div>
                <div className="p-2 rounded-lg bg-red-500/10 border border-red-500/20 text-center"><div className="text-lg font-bold text-red-300">{hbResult.apis?.hiddenEndpoints?.length||0}</div><div className="text-[9px] text-muted-foreground">مخفية (في الكود)</div></div>
              </div>
              {hbResult.apis?.authTokensFound?.length>0&&<div>
                <div className="text-xs font-semibold text-red-300 mb-2">رموز المصادقة المكتشفة ({hbResult.apis.authTokensFound.length})</div>
                <div className="flex flex-wrap gap-1">{hbResult.apis.authTokensFound.map((t:string,i:number)=><span key={i} className="text-[10px] px-2 py-1 rounded-full bg-red-500/10 border border-red-500/20 text-red-300 font-mono">{t}</span>)}</div>
              </div>}
              {hbResult.apis?.discovered?.length>0&&<div>
                <div className="text-xs font-semibold text-indigo-300 mb-2">APIs المكتشفة عبر الشبكة ({hbResult.apis.discovered.length})</div>
                <div className="space-y-1 max-h-60 overflow-y-auto">{hbResult.apis.discovered.slice(0,50).map((api:any,i:number)=>(
                  <div key={i} className="flex items-center gap-2 bg-muted/10 rounded-lg px-3 py-2 text-[11px]">
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${api.method==="GET"?"bg-emerald-500/20 text-emerald-300":api.method==="POST"?"bg-blue-500/20 text-blue-300":"bg-orange-500/20 text-orange-300"}`}>{api.method}</span>
                    <span className="font-mono text-muted-foreground flex-1 break-all">{api.url}</span>
                    <span className={`text-[9px] px-1.5 py-0.5 rounded-full ${api.type==="rest"?"bg-indigo-500/15 text-indigo-300":api.type==="graphql"?"bg-pink-500/15 text-pink-300":"bg-muted/20 text-muted-foreground"}`}>{api.type}</span>
                    {api.authType&&<span className="text-[9px] px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-300">{api.authType}</span>}
                    <span className="text-[9px] text-muted-foreground">{api.category}</span>
                  </div>
                ))}</div>
              </div>}
              {hbResult.apis?.hiddenEndpoints?.length>0&&<div>
                <div className="text-xs font-semibold text-amber-300 mb-2">Endpoints مخفية في الكود المصدري ({hbResult.apis.hiddenEndpoints.length})</div>
                <div className="flex flex-wrap gap-1 max-h-40 overflow-y-auto">{hbResult.apis.hiddenEndpoints.slice(0,50).map((ep:string,i:number)=><span key={i} className="text-[10px] px-2 py-1 rounded-full bg-amber-500/10 border border-amber-500/20 text-amber-300 font-mono">{ep}</span>)}</div>
              </div>}
            </div>},
            {key:"jsRuntime",title:"تحليل JS Runtime",icon:<Code className="w-4 h-4"/>,color:"violet",content:()=><div className="space-y-3">
              <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                <div className="p-2 rounded-lg bg-violet-500/10 border border-violet-500/20 text-center"><div className="text-lg font-bold text-violet-300">{hbResult.jsRuntime?.consoleMessages||0}</div><div className="text-[9px] text-muted-foreground">Console</div></div>
                <div className="p-2 rounded-lg bg-red-500/10 border border-red-500/20 text-center"><div className="text-lg font-bold text-red-300">{hbResult.jsRuntime?.errors||0}</div><div className="text-[9px] text-muted-foreground">Errors</div></div>
                <div className="p-2 rounded-lg bg-yellow-500/10 border border-yellow-500/20 text-center"><div className="text-lg font-bold text-yellow-300">{hbResult.jsRuntime?.warnings||0}</div><div className="text-[9px] text-muted-foreground">Warnings</div></div>
                <div className="p-2 rounded-lg bg-orange-500/10 border border-orange-500/20 text-center"><div className="text-lg font-bold text-orange-300">{hbResult.jsRuntime?.evalCalls||0}</div><div className="text-[9px] text-muted-foreground">eval()</div></div>
                <div className="p-2 rounded-lg bg-cyan-500/10 border border-cyan-500/20 text-center"><div className="text-lg font-bold text-cyan-300">{hbResult.jsRuntime?.timers||0}</div><div className="text-[9px] text-muted-foreground">Timers</div></div>
              </div>
              {hbResult.jsRuntime?.globalVariables?.length>0&&<div>
                <div className="text-xs font-semibold text-violet-300 mb-2">المتغيرات العامة المكشوفة ({hbResult.jsRuntime.globalVariables.length})</div>
                <div className="space-y-1 max-h-40 overflow-y-auto">{hbResult.jsRuntime.globalVariables.slice(0,40).map((v:any,i:number)=>(
                  <div key={i} className="flex items-center gap-2 bg-muted/10 rounded px-2 py-1 text-[10px]">
                    <span className="font-mono text-violet-300 font-bold">{v.name}</span>
                    <span className="text-muted-foreground">({v.type})</span>
                    <span className="font-mono text-muted-foreground/70 flex-1 truncate max-w-[300px]">{v.value.slice(0,120)}</span>
                  </div>
                ))}</div>
              </div>}
              {hbResult.jsRuntime?.storageAccess?.length>0&&<div>
                <div className="text-xs font-semibold text-cyan-300 mb-2">Storage ({hbResult.jsRuntime.storageAccess.length})</div>
                <div className="space-y-1 max-h-40 overflow-y-auto">{hbResult.jsRuntime.storageAccess.slice(0,30).map((s:any,i:number)=>(
                  <div key={i} className="flex items-center gap-2 bg-muted/10 rounded px-2 py-1 text-[10px]">
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${s.type==="localStorage"?"bg-cyan-500/20 text-cyan-300":s.type==="cookie"?"bg-amber-500/20 text-amber-300":"bg-violet-500/20 text-violet-300"}`}>{s.type}</span>
                    <span className="font-mono text-white/80 font-bold">{s.key}</span>
                    <span className="font-mono text-muted-foreground/60 flex-1 truncate max-w-[300px]">{s.value.slice(0,80)}</span>
                  </div>
                ))}</div>
              </div>}
              {hbResult.jsRuntime?.dynamicScripts?.length>0&&<div>
                <div className="text-xs font-semibold text-orange-300 mb-2">سكريبتات محملة ديناميكياً ({hbResult.jsRuntime.dynamicScripts.length})</div>
                <div className="space-y-1 max-h-32 overflow-y-auto">{hbResult.jsRuntime.dynamicScripts.map((s:any,i:number)=><div key={i} className="text-[10px] font-mono text-orange-200/80 bg-orange-500/5 rounded px-2 py-1 break-all">{s.url}</div>)}</div>
              </div>}
              {hbResult.jsRuntime?.events?.filter((e:any)=>e.type==="error").length>0&&<div>
                <div className="text-xs font-semibold text-red-300 mb-2">أخطاء JS Runtime ({hbResult.jsRuntime.events.filter((e:any)=>e.type==="error").length})</div>
                <div className="space-y-1 max-h-40 overflow-y-auto">{hbResult.jsRuntime.events.filter((e:any)=>e.type==="error").slice(0,20).map((e:any,i:number)=>(
                  <div key={i} className="bg-red-500/5 rounded-lg px-3 py-2 text-[10px]">
                    <div className="text-red-200/90 font-mono break-all">{e.message}</div>
                    {e.source&&<div className="text-red-200/50 text-[9px] mt-1">{e.source}</div>}
                  </div>
                ))}</div>
              </div>}
            </div>},
            {key:"performance",title:"الأداء — Performance Metrics",icon:<Activity className="w-4 h-4"/>,color:"emerald",content:()=><div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-center">
                <div className="text-xl font-bold text-emerald-300">{hbResult.performance?.domContentLoaded||0}ms</div>
                <div className="text-[9px] text-muted-foreground">DOM Content Loaded</div>
              </div>
              <div className="p-3 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-center">
                <div className="text-xl font-bold text-cyan-300">{hbResult.performance?.firstPaint||0}ms</div>
                <div className="text-[9px] text-muted-foreground">First Paint</div>
              </div>
              <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-center">
                <div className="text-xl font-bold text-blue-300">{hbResult.performance?.largestContentfulPaint||0}ms</div>
                <div className="text-[9px] text-muted-foreground">LCP</div>
              </div>
              <div className="p-3 rounded-xl bg-violet-500/10 border border-violet-500/20 text-center">
                <div className="text-xl font-bold text-violet-300">{hbResult.performance?.domNodes||0}</div>
                <div className="text-[9px] text-muted-foreground">DOM Nodes</div>
              </div>
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-center">
                <div className="text-xl font-bold text-amber-300">{((hbResult.performance?.usedJSHeapSize||0)/1024).toFixed(1)} MB</div>
                <div className="text-[9px] text-muted-foreground">JS Heap Used</div>
              </div>
              <div className="p-3 rounded-xl bg-orange-500/10 border border-orange-500/20 text-center">
                <div className="text-xl font-bold text-orange-300">{((hbResult.performance?.totalJSHeapSize||0)/1024).toFixed(1)} MB</div>
                <div className="text-[9px] text-muted-foreground">JS Heap Total</div>
              </div>
              <div className="p-3 rounded-xl bg-pink-500/10 border border-pink-500/20 text-center">
                <div className="text-xl font-bold text-pink-300">{hbResult.performance?.fullLoad||0}ms</div>
                <div className="text-[9px] text-muted-foreground">Full Load</div>
              </div>
              <div className="p-3 rounded-xl bg-teal-500/10 border border-teal-500/20 text-center">
                <div className="text-xl font-bold text-teal-300">{hbResult.performance?.jsEventListeners>=0?hbResult.performance.jsEventListeners:"N/A"}</div>
                <div className="text-[9px] text-muted-foreground">Event Listeners</div>
              </div>
            </div>},
            {key:"security",title:"الأمان — Security",icon:<Shield className="w-4 h-4"/>,color:"red",content:()=><div className="space-y-3">
              {hbResult.security?.mixedContent?.length>0&&<div>
                <div className="text-xs font-semibold text-red-300 mb-2">Mixed Content ({hbResult.security.mixedContent.length})</div>
                <div className="space-y-1 max-h-32 overflow-y-auto">{hbResult.security.mixedContent.slice(0,15).map((u:string,i:number)=><div key={i} className="text-[10px] font-mono text-red-200/80 bg-red-500/5 rounded px-2 py-1 break-all">{u}</div>)}</div>
              </div>}
              {hbResult.security?.exposedSourceMaps?.length>0&&<div>
                <div className="text-xs font-semibold text-amber-300 mb-2">Source Maps مكشوفة ({hbResult.security.exposedSourceMaps.length})</div>
                <div className="space-y-1 max-h-32 overflow-y-auto">{hbResult.security.exposedSourceMaps.slice(0,15).map((u:string,i:number)=><div key={i} className="text-[10px] font-mono text-amber-200/80 bg-amber-500/5 rounded px-2 py-1 break-all">{u}</div>)}</div>
              </div>}
              {Object.keys(hbResult.security?.corsHeaders||{}).length>0&&<div>
                <div className="text-xs font-semibold text-cyan-300 mb-2">CORS Headers</div>
                <div className="space-y-1">{Object.entries(hbResult.security.corsHeaders).map(([k,v]:any)=><div key={k} className="flex items-center gap-2 text-[10px]"><span className="font-mono text-cyan-300">{k}:</span><span className="font-mono text-muted-foreground">{v}</span></div>)}</div>
              </div>}
              {hbResult.security?.serviceWorkers?.length>0&&<div>
                <div className="text-xs font-semibold text-violet-300 mb-2">Service Workers ({hbResult.security.serviceWorkers.length})</div>
                <div className="space-y-1">{hbResult.security.serviceWorkers.map((u:string,i:number)=><div key={i} className="text-[10px] font-mono text-violet-200/80 bg-violet-500/5 rounded px-2 py-1 break-all">{u}</div>)}</div>
              </div>}
              {!hbResult.security?.mixedContent?.length&&!hbResult.security?.exposedSourceMaps?.length&&Object.keys(hbResult.security?.corsHeaders||{}).length===0&&<div className="text-center text-sm text-emerald-300 py-4">لم يُكتشف محتوى مختلط أو source maps مكشوفة</div>}
            </div>},
          ].map(section=>{
            const isOpen=hbExpanded.has(section.key);
            return(<div key={section.key} className={`bg-gradient-to-r from-${section.color}-900/20 to-${section.color}-900/10 border border-${section.color}-500/30 rounded-2xl overflow-hidden`}>
              <div className="flex items-center justify-between p-4 cursor-pointer hover:bg-white/5 transition-all" onClick={()=>{const next=new Set(hbExpanded);if(next.has(section.key))next.delete(section.key);else next.add(section.key);setHbExpanded(next);}}>
                <div className="flex items-center gap-2">
                  {section.icon}
                  <h3 className={`text-sm font-bold text-${section.color}-300`}>{section.title}</h3>
                </div>
                {isOpen?<ChevronDown className="w-4 h-4 text-muted-foreground"/>:<ChevronRight className="w-4 h-4 text-muted-foreground"/>}
              </div>
              {isOpen&&<div className="px-4 pb-4">{section.content()}</div>}
            </div>);
          })}
        </div>}

        {/* ══ CLONE RESULT (standalone — no pentest) ══ */}
        {cloneResult&&!wpResult&&<div className="bg-gradient-to-r from-emerald-900/30 to-teal-900/30 border-2 border-emerald-500/40 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <h3 className="text-lg font-bold text-emerald-300 flex items-center gap-2"><Layers className="w-5 h-5"/>نتائج استنساخ الموقع — Website Clone</h3>
            <div className="flex items-center gap-2">
              <Button onClick={downloadClonedHtml} variant="outline" size="sm" className="gap-2 border-emerald-500/30 text-emerald-300"><Download className="w-4 h-4"/>تحميل النسخة (HTML)</Button>
              <Button onClick={()=>{setCloneResult(null);setCloneUrl("");}} variant="outline" size="sm" className="gap-2 border-red-500/30 text-red-300"><X className="w-4 h-4"/>إغلاق</Button>
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl text-center border bg-emerald-500/10 border-emerald-500/30">
              <div className="text-2xl font-bold text-emerald-300">{cloneResult.totalFiles}</div>
              <div className="text-[10px] text-muted-foreground">ملفات مستنسخة</div>
            </div>
            <div className="p-3 rounded-xl text-center border bg-teal-500/10 border-teal-500/30">
              <div className="text-2xl font-bold text-teal-300">{cloneResult.totalSizeFormatted}</div>
              <div className="text-[10px] text-muted-foreground">الحجم الكلي</div>
            </div>
            <div className="p-3 rounded-xl text-center border bg-cyan-500/10 border-cyan-500/30">
              <div className="text-2xl font-bold text-cyan-300">{cloneResult.technologies?.length||0}</div>
              <div className="text-[10px] text-muted-foreground">تقنيات مكتشفة</div>
            </div>
            <div className="p-3 rounded-xl text-center border bg-blue-500/10 border-blue-500/30">
              <div className="text-2xl font-bold text-blue-300">{cloneResult.files?.filter((f:any)=>f.type==="js").length||0}</div>
              <div className="text-[10px] text-muted-foreground">ملفات JavaScript</div>
            </div>
          </div>
          {cloneResult.technologies?.length>0&&<div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-muted-foreground">التقنيات:</span>
            {cloneResult.technologies.map((t:string,i:number)=><span key={i} className="text-[11px] px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">{t}</span>)}
          </div>}
          <div className="space-y-1 max-h-60 overflow-y-auto">
            <div className="text-sm font-semibold text-emerald-300 mb-2">الملفات المستنسخة:</div>
            {cloneResult.files?.map((f:any,i:number)=>(
              <div key={i} className="flex items-center justify-between bg-muted/10 rounded-lg px-3 py-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${f.type==="html"?"bg-orange-400":f.type==="js"?"bg-yellow-400":f.type==="css"?"bg-blue-400":f.type==="font"?"bg-purple-400":f.type==="image"?"bg-green-400":"bg-gray-400"}`}/>
                  <span className="font-mono text-muted-foreground">{f.path}</span>
                </div>
                <span className="text-muted-foreground">{f.size>1024?(f.size/1024).toFixed(1)+" KB":f.size+" B"}</span>
              </div>
            ))}
          </div>
          <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-4 text-center">
            <p className="text-sm text-emerald-200 font-semibold">تم استنساخ الموقع بنجاح — هذا يثبت أن واجهة الموقع الأمامية (HTML/CSS/JS) قابلة للنسخ الكامل من قبل أي مهاجم</p>
            <p className="text-xs text-muted-foreground mt-1">التاريخ: {new Date(cloneResult.clonedAt).toLocaleString("ar-EG")} · الموقع: {cloneResult.url}</p>
          </div>
        </div>}

        {/* ══ WEB PENTEST — Results ══ */}
        {cpMode==="web"&&wpResult&&<>
          <div className="bg-gradient-to-r from-purple-900/40 to-pink-900/40 border border-purple-500/30 rounded-2xl p-5">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div>
                <h2 className="text-xl font-bold flex items-center gap-2"><Globe className="w-6 h-6 text-purple-400"/>{wpResult.scanMode==="unified"?"تقرير موحد — Cipher-7 + Headless Browser (32 مرحلة)":"تقرير Cipher-7 v11.0 — اختبار اختراق الويب (25 مرحلة)"}</h2>
                <p className="text-xs text-muted-foreground mt-1">الموقع: <span className="text-purple-300 font-mono">{wpResult.targetUrl}</span> · {new Date(wpResult.generatedAt).toLocaleString("ar-EG")}</p>
              </div>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{setWpResult(null);setHbResult(null);setWpUrl("");setWpStepsRevealed([]);setWpActiveStep(0);setWpShowDevMsg(false);setWpShowExposedSecrets(false);setWpShowPoE(false);setWpShowBackendExposures(false);setCloneResult(null);}} variant="outline" className="gap-2 border-purple-500/30 text-purple-300"><Undo2 className="w-4 h-4"/>اختبار جديد</Button>
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(wpResult,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`web-pentest-${Date.now()}.json`;a.click();URL.revokeObjectURL(url);}} variant="outline" className="gap-2 border-purple-500/30 text-purple-300"><Download className="w-4 h-4"/>تصدير JSON</Button>
                <Button onClick={()=>setWpShowReport(v=>!v)} variant="outline" className="gap-2 border-purple-500/30 text-purple-300"><BookOpen className="w-4 h-4"/>{wpShowReport?"إخفاء التقرير":"التقرير الكامل"}</Button>
                <Button onClick={()=>setWpShowExposedSecrets(v=>!v)} variant="outline" className="gap-2 border-red-500/30 text-red-300"><Key className="w-4 h-4"/>{wpShowExposedSecrets?"إخفاء الأسرار":"الأسرار المكشوفة"}</Button>
                <Button onClick={()=>setWpShowPoE(v=>!v)} variant="outline" className={`gap-2 ${(wpResult.proof_of_exposure?.totalExposures>0||wpResult.proof_of_exposure?.validSecrets>0)?"border-red-500/50 text-red-300 bg-red-500/10":"border-emerald-500/30 text-emerald-300"}`}><Shield className="w-4 h-4"/>{wpShowPoE?"إخفاء PoE":`إثبات التعرض (${wpResult.proof_of_exposure?.totalExposures||0}) + تحقق (${wpResult.proof_of_exposure?.totalValidated||0})`}</Button>
                <Button onClick={()=>setWpShowBackendExposures(v=>!v)} variant="outline" className={`gap-2 ${wpResult.backendExposures?.totalBackendExposures>0?"border-rose-500/50 text-rose-300 bg-rose-500/10 animate-pulse":"border-slate-500/30 text-slate-300"}`}><Flame className="w-4 h-4"/>{wpShowBackendExposures?"إخفاء Backend":"استغلال الخادم"+(wpResult.backendExposures?.totalBackendExposures>0?` (${wpResult.backendExposures.totalBackendExposures})`:"")}</Button>
                <Button onClick={()=>setWpShowBrowser(v=>!v)} variant="outline" className={`gap-2 ${wpResult.headlessBrowser?.enabled?"border-cyan-500/50 text-cyan-300 bg-cyan-500/10":"border-muted text-muted-foreground"}`}><Monitor className="w-4 h-4"/>{wpShowBrowser?"إخفاء المتصفح":`المتصفح الحقيقي ${wpResult.headlessBrowser?.enabled?"✅":"❌"}`}</Button>
                <Button onClick={()=>setWpShowDevMsg(v=>!v)} variant="outline" className="gap-2 border-yellow-500/30 text-yellow-300"><AlertTriangle className="w-4 h-4"/>{wpShowDevMsg?"إخفاء رسالة المبرمج":"رسالة للمبرمج"}</Button>
                <Button onClick={()=>doCloneWebsite(wpResult?.targetUrl||wpUrl)} disabled={cloneLoading} variant="outline" className="gap-2 border-emerald-500/30 text-emerald-300 bg-emerald-500/10">{cloneLoading?<Loader2 className="w-4 h-4 animate-spin"/>:<Layers className="w-4 h-4"/>}{cloneLoading?"جاري الاستنساخ...":"استنساخ الموقع (مع بيانات الفحص)"}</Button>
              </div>
            </div>
          </div>

          {/* Risk Score Dashboard */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div className={`p-4 rounded-xl border text-center ${wpResult.summary.riskScore>60?"bg-red-500/10 border-red-500/40 shadow-lg shadow-red-900/20":"bg-purple-500/10 border-purple-500/30"}`}>
              <div className={`text-4xl font-black ${wpResult.summary.riskScore>60?"text-red-400":wpResult.summary.riskScore>30?"text-yellow-400":"text-emerald-400"}`}>{wpResult.summary.riskScore}</div>
              <div className="text-[10px] text-muted-foreground mt-1">درجة الخطورة /100</div>
              <div className={`text-[11px] mt-1 font-semibold ${wpResult.summary.riskScore>60?"text-red-400":"text-emerald-400"}`}>{wpResult.summary.riskScore>60?"خطر مرتفع":wpResult.summary.riskScore>30?"خطر متوسط":"آمن نسبياً"}</div>
            </div>
            <div className="p-4 rounded-xl border bg-red-500/10 border-red-500/30 text-center">
              <div className="text-3xl font-bold text-red-400">{wpResult.summary.criticalCount}</div>
              <div className="text-[10px] text-muted-foreground mt-1">ثغرات حرجة</div>
            </div>
            <div className="p-4 rounded-xl border bg-orange-500/10 border-orange-500/30 text-center">
              <div className="text-3xl font-bold text-orange-400">{wpResult.summary.highCount}</div>
              <div className="text-[10px] text-muted-foreground mt-1">تحذيرات</div>
            </div>
            <div className="p-4 rounded-xl border bg-blue-500/10 border-blue-500/30 text-center">
              <div className="text-3xl font-bold text-blue-400">{wpResult.summary.extractedKeys?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">مفاتيح مستخرجة</div>
            </div>
            <div className="p-4 rounded-xl border bg-violet-500/10 border-violet-500/30 text-center">
              <div className="text-3xl font-bold text-violet-400">{wpResult.summary.extractedEndpoints?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">نقاط دخول API</div>
            </div>
          </div>

          {/* Technologies & Cloud Providers */}
          {(wpResult.summary?.technologies?.length>0||wpResult.summary?.cloudProviders?.length>0)&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-border/50 rounded-xl px-4 py-3">
            <span className="text-xs text-muted-foreground font-semibold">تقنيات مكتشفة:</span>
            {wpResult.summary.technologies?.map((t:string,i:number)=><span key={`t${i}`} className="text-[11px] px-3 py-1 rounded-full font-medium bg-purple-500/10 border border-purple-500/30 text-purple-300">{t}</span>)}
            {wpResult.summary.cloudProviders?.map((p:string,i:number)=><span key={`c${i}`} className="text-[11px] px-3 py-1 rounded-full font-medium bg-cyan-500/10 border border-cyan-500/30 text-cyan-300">{p}</span>)}
          </div>}

          {/* Missing Headers */}
          {wpResult.summary?.missingHeaders?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-red-500/20 rounded-xl px-4 py-3">
            <span className="text-xs text-red-300 font-semibold">ترويسات أمنية مفقودة:</span>
            {wpResult.summary.missingHeaders.map((h:string,i:number)=><span key={i} className="text-[11px] px-3 py-1 rounded-full font-medium bg-red-500/10 border border-red-500/30 text-red-300">{h}</span>)}
          </div>}

          {/* Accessible Paths */}
          {wpResult.summary?.accessiblePaths?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-yellow-500/20 rounded-xl px-4 py-3">
            <span className="text-xs text-yellow-300 font-semibold">مسارات حساسة متاحة:</span>
            {wpResult.summary.accessiblePaths.map((p:string,i:number)=><code key={i} className="text-[11px] px-3 py-1 rounded-full bg-yellow-500/10 border border-yellow-500/30 text-yellow-200 font-mono">{p}</code>)}
          </div>}

          {/* AI Report */}
          {wpShowReport&&wpResult.report&&<div className="bg-black/30 border border-purple-500/20 rounded-2xl p-5 max-h-[500px] overflow-y-auto">
            <h3 className="text-sm font-bold text-purple-300 mb-3 flex items-center gap-2"><BookOpen className="w-4 h-4"/>التقرير الكامل — Cipher-7 Web Pentest</h3>
            <div className="whitespace-pre-wrap text-[12px] text-muted-foreground leading-relaxed font-mono">{wpResult.report}</div>
          </div>}

          {/* 14 Steps with full details */}
          <div className="space-y-3">
            <div className="text-sm font-semibold text-purple-300 flex items-center gap-2"><Terminal className="w-4 h-4"/>مراحل اختبار اختراق الويب (14 مرحلة)</div>
            {wpResult.steps.map((step:any)=>{
              const isOpen=wpExpanded.has(step.id);
              const statusColors:Record<string,string>={danger:"border-red-500/40 bg-red-500/5",critical:"border-red-500/40 bg-red-500/5",warning:"border-orange-500/30 bg-orange-500/5",info:"border-blue-500/20 bg-blue-500/5",success:"border-emerald-500/30 bg-emerald-500/5"};
              const statusIcons:Record<string,string>={danger:"🔴",critical:"🔴",warning:"🟡",info:"🔵",success:"🟢"};
              const statusLabels:Record<string,string>={danger:"خطر",critical:"حرج",warning:"تحذير",info:"معلومة",success:"آمن"};
              return(<div key={step.id} className={`rounded-xl border overflow-hidden transition-all ${statusColors[step.status]||"border-border"}`}>
                <button onClick={()=>{const n=new Set(wpExpanded);if(n.has(step.id))n.delete(step.id);else n.add(step.id);setWpExpanded(n);}} className="w-full flex items-center gap-3 p-4 hover:bg-white/5 transition-all text-right">
                  <span className="w-10 h-10 rounded-full bg-muted/30 flex items-center justify-center text-sm font-bold text-purple-400 shrink-0">{step.id}</span>
                  <div className="flex-1 text-right">
                    <div className="font-semibold text-sm">{step.title}</div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">{step.details}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] px-2 py-1 rounded-full border bg-muted/20 font-medium">{statusIcons[step.status]} {statusLabels[step.status]}</span>
                    <span className="text-[10px] text-muted-foreground bg-muted/10 px-2 py-0.5 rounded-full">{step.findings?.length||0} نتائج</span>
                    {isOpen?<ChevronDown className="w-4 h-4 text-muted-foreground"/>:<ChevronRight className="w-4 h-4 text-muted-foreground"/>}
                  </div>
                </button>
                {isOpen&&<div className="border-t border-border/30 p-4 space-y-3 bg-black/20">
                  {step.findings?.length>0&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-purple-300 flex items-center gap-1"><Search className="w-3 h-3"/>الاكتشافات ({step.findings.length})</div>
                    <div className="bg-black/30 rounded-lg p-3 max-h-[400px] overflow-y-auto space-y-0.5">
                      {step.findings.map((f:string,fi:number)=><div key={fi} className={`text-[11px] font-mono ${f.includes("🔴")||f.includes("CRITICAL")?"text-red-300":f.includes("✅")?"text-emerald-300":f.includes("⚠️")||f.includes("🟡")?"text-yellow-300":f.includes("═══")?"text-purple-300 font-bold":"text-muted-foreground"}`}>{f}</div>)}
                    </div>
                  </div>}
                  {step.commands?.length>0&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-purple-300 flex items-center gap-1"><Terminal className="w-3 h-3"/>أوامر الاختبار ({step.commands.length})</div>
                    <div className="bg-black/40 rounded-lg p-3 space-y-1">
                      {step.commands.map((cmd:string,ci:number)=><div key={ci} className="flex items-center gap-2 text-[11px] font-mono text-purple-200/80 hover:text-purple-100 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(cmd);toast.success("تم النسخ");}}><span className="text-purple-500">$</span>{cmd}</div>)}
                    </div>
                  </div>}
                  {step.pythonScript&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-purple-300 flex items-center gap-1"><Code className="w-3 h-3"/>Python Script</div>
                    <div className="bg-black/40 rounded-lg p-3 max-h-48 overflow-y-auto">
                      <pre className="text-[10px] text-green-300/80 font-mono whitespace-pre-wrap">{step.pythonScript}</pre>
                    </div>
                    <Button onClick={()=>{const b=new Blob([step.pythonScript],{type:"text/plain"});const u=URL.createObjectURL(b);const a=document.createElement("a");a.href=u;a.download=`cipher7_web_pentest.py`;a.click();URL.revokeObjectURL(u);}} variant="outline" size="sm" className="gap-1 text-[10px] border-purple-500/30 text-purple-300"><Download className="w-3 h-3"/>تحميل السكريبت</Button>
                  </div>}
                </div>}
              </div>);
            })}
          </div>

          {/* Cipher-7 Summary */}
          {wpResult.cipher7&&<div className="bg-gradient-to-r from-purple-900/30 to-pink-900/30 border border-purple-500/30 rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-bold text-purple-300 flex items-center gap-2"><Shield className="w-4 h-4"/>ملخص Cipher-7 Web Engine</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl bg-purple-500/10 border border-purple-500/20 text-center">
                <div className="text-2xl font-bold text-purple-300">{wpResult.cipher7.totalFindings}</div>
                <div className="text-[10px] text-muted-foreground">إجمالي الاكتشافات</div>
              </div>
              <div className="p-3 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-center">
                <div className="text-2xl font-bold text-cyan-300">{wpResult.cipher7.crypto?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">تشفير مفكوك</div>
              </div>
              <div className="p-3 rounded-xl bg-orange-500/10 border border-orange-500/20 text-center">
                <div className="text-2xl font-bold text-orange-300">{wpResult.cipher7.aws?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">AWS findings</div>
              </div>
              <div className="p-3 rounded-xl bg-pink-500/10 border border-pink-500/20 text-center">
                <div className="text-lg font-bold text-pink-300">v{wpResult.cipher7.engineVersion}</div>
                <div className="text-[10px] text-muted-foreground">إصدار المحرك</div>
              </div>
            </div>
          </div>}

          {/* ══ EXPOSED SECRETS — Full plaintext display ══ */}
          {wpShowExposedSecrets&&<div className="bg-gradient-to-r from-red-900/40 to-orange-900/40 border-2 border-red-500/50 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-red-300 flex items-center gap-2"><Key className="w-5 h-5"/>الأسرار والمفاتيح المكشوفة — بدون تشفير</h3>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{
                  const report=buildExposedSecretsText(wpResult);
                  const blob=new Blob([report],{type:"text/plain;charset=utf-8"});
                  const url=URL.createObjectURL(blob);
                  const a=document.createElement("a");a.href=url;a.download=`exposed-secrets-${Date.now()}.txt`;a.click();URL.revokeObjectURL(url);
                }} variant="outline" size="sm" className="gap-1 text-[10px] border-red-500/30 text-red-300"><Download className="w-3 h-3"/>تحميل التقرير</Button>
                <Button onClick={()=>{
                  const report=buildExposedSecretsText(wpResult);
                  navigator.clipboard.writeText(report);toast.success("تم نسخ تقرير الأسرار");
                }} variant="outline" size="sm" className="gap-1 text-[10px] border-red-500/30 text-red-300"><Copy className="w-3 h-3"/>نسخ</Button>
              </div>
            </div>
            <div className="bg-red-500/5 border border-red-500/20 rounded-xl p-3">
              <div className="text-[11px] text-red-300/80 flex items-center gap-2 mb-2"><AlertTriangle className="w-4 h-4"/>هذا القسم يعرض جميع المفاتيح والأسرار المكتشفة بدون أي تشفير — كدليل على ضعف أمان الموقع</div>
            </div>

            {/* API Keys & Secrets */}
            {wpResult.exposedSecrets?.secrets?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-red-300 flex items-center gap-2"><Key className="w-4 h-4"/>المفاتيح والأسرار ({wpResult.exposedSecrets.secrets.length})</div>
              <div className="bg-black/40 rounded-xl p-4 max-h-[400px] overflow-y-auto space-y-2">
                {wpResult.exposedSecrets.secrets.map((s:any,i:number)=>(
                  <div key={i} className="flex flex-col gap-1 p-3 rounded-lg bg-red-500/5 border border-red-500/20 hover:border-red-500/40 transition-all cursor-pointer" onClick={()=>{navigator.clipboard.writeText(s.value);toast.success("تم نسخ القيمة");}}>
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-red-400">{s.type}</span>
                      <span className="text-[9px] text-muted-foreground bg-muted/20 px-2 py-0.5 rounded-full">{s.source}</span>
                    </div>
                    <code className="text-[12px] text-red-200 font-mono break-all select-all">{s.value}</code>
                  </div>
                ))}
              </div>
            </div>}

            {/* Firebase Config */}
            {wpResult.exposedSecrets?.firebase&&Object.values(wpResult.exposedSecrets.firebase).some(Boolean)&&<div className="space-y-2">
              <div className="text-sm font-semibold text-orange-300 flex items-center gap-2"><Flame className="w-4 h-4"/>إعدادات Firebase المكشوفة</div>
              <div className="bg-black/40 rounded-xl p-4 space-y-1">
                {Object.entries(wpResult.exposedSecrets.firebase).filter(([,v])=>v).map(([k,v]:any)=>(
                  <div key={k} className="flex items-center justify-between p-2 rounded-lg hover:bg-orange-500/5 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(v);toast.success("تم نسخ القيمة");}}>
                    <span className="text-[11px] text-orange-400 font-semibold">{k}</span>
                    <code className="text-[12px] text-orange-200 font-mono select-all">{v}</code>
                  </div>
                ))}
              </div>
            </div>}

            {/* Webhooks */}
            {wpResult.exposedSecrets?.webhooks&&(wpResult.exposedSecrets.webhooks.telegram?.length>0||wpResult.exposedSecrets.webhooks.slack?.length>0||wpResult.exposedSecrets.webhooks.discord?.length>0)&&<div className="space-y-2">
              <div className="text-sm font-semibold text-yellow-300 flex items-center gap-2"><Globe className="w-4 h-4"/>Webhooks والتوكنات المكشوفة</div>
              <div className="bg-black/40 rounded-xl p-4 space-y-1">
                {wpResult.exposedSecrets.webhooks.telegram?.map((t:string,i:number)=>(
                  <div key={`tg${i}`} className="flex items-center gap-2 p-2 rounded-lg hover:bg-yellow-500/5 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(t);toast.success("تم نسخ التوكن");}}>
                    <span className="text-[11px] text-yellow-400 font-semibold">Telegram Bot:</span>
                    <code className="text-[12px] text-yellow-200 font-mono select-all">{t}</code>
                  </div>
                ))}
                {wpResult.exposedSecrets.webhooks.slack?.map((s:string,i:number)=>(
                  <div key={`sl${i}`} className="flex items-center gap-2 p-2 rounded-lg hover:bg-yellow-500/5 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(s);toast.success("تم النسخ");}}>
                    <span className="text-[11px] text-yellow-400 font-semibold">Slack:</span>
                    <code className="text-[12px] text-yellow-200 font-mono select-all break-all">{s}</code>
                  </div>
                ))}
                {wpResult.exposedSecrets.webhooks.discord?.map((d:string,i:number)=>(
                  <div key={`dc${i}`} className="flex items-center gap-2 p-2 rounded-lg hover:bg-yellow-500/5 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(d);toast.success("تم النسخ");}}>
                    <span className="text-[11px] text-yellow-400 font-semibold">Discord:</span>
                    <code className="text-[12px] text-yellow-200 font-mono select-all break-all">{d}</code>
                  </div>
                ))}
              </div>
            </div>}

            {/* AWS Resources */}
            {wpResult.exposedSecrets?.aws?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-cyan-300 flex items-center gap-2"><Database className="w-4 h-4"/>موارد AWS المكشوفة</div>
              <div className="bg-black/40 rounded-xl p-4 space-y-2">
                {wpResult.exposedSecrets.aws.map((f:any,i:number)=>(
                  <div key={i} className="flex flex-col gap-1 p-2 rounded-lg bg-cyan-500/5 border border-cyan-500/20 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(f.value);toast.success("تم النسخ");}}>
                    <div className="flex items-center justify-between">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${f.severity==="critical"?"bg-red-500/20 text-red-300 border border-red-500/40":"bg-yellow-500/20 text-yellow-300 border border-yellow-500/40"}`}>{f.severity.toUpperCase()}</span>
                      <span className="text-[10px] text-cyan-400">{f.category}</span>
                    </div>
                    <code className="text-[12px] text-cyan-200 font-mono select-all break-all">{f.value}</code>
                    <span className="text-[10px] text-muted-foreground">{f.detail}</span>
                  </div>
                ))}
              </div>
            </div>}

            {/* Fallback: show extractedKeys from summary if exposedSecrets not available */}
            {!wpResult.exposedSecrets&&wpResult.summary?.extractedKeys?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-red-300 flex items-center gap-2"><Key className="w-4 h-4"/>المفاتيح والأسرار ({wpResult.summary.extractedKeys.length})</div>
              <div className="bg-black/40 rounded-xl p-4 max-h-[400px] overflow-y-auto space-y-2">
                {wpResult.summary.extractedKeys.map((s:any,i:number)=>(
                  <div key={i} className="flex flex-col gap-1 p-3 rounded-lg bg-red-500/5 border border-red-500/20 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(typeof s==="string"?s:s.value);toast.success("تم نسخ القيمة");}}>
                    <span className="text-[11px] font-bold text-red-400">{typeof s==="string"?"Secret":s.type}</span>
                    <code className="text-[12px] text-red-200 font-mono break-all select-all">{typeof s==="string"?s:s.value}</code>
                  </div>
                ))}
              </div>
            </div>}
          </div>}

          {/* ══ PROOF OF EXPOSURE (PoE) — Deep Asset Discovery ══ */}
          {wpShowPoE&&wpResult.proof_of_exposure&&<div className="bg-gradient-to-r from-red-900/40 via-orange-900/30 to-yellow-900/40 border-2 border-red-500/50 rounded-2xl p-5 space-y-5">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-red-300 flex items-center gap-2"><Shield className="w-5 h-5"/>إثبات التعرض الفعلي — Proof of Exposure (PoE)</h3>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(wpResult.proof_of_exposure,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`poe-report-${Date.now()}.json`;a.click();URL.revokeObjectURL(url);}} variant="outline" size="sm" className="gap-1 text-[10px] border-red-500/30 text-red-300"><Download className="w-3 h-3"/>تصدير PoE</Button>
              </div>
            </div>

            {/* PoE Summary Cards */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className={`p-4 rounded-xl border text-center ${wpResult.proof_of_exposure.extracted_plaintext_secrets?.length>0?"bg-red-500/10 border-red-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-red-400">{wpResult.proof_of_exposure.extracted_plaintext_secrets?.length||0}</div>
                <div className="text-[10px] text-muted-foreground mt-1">أسرار نص صريح</div>
              </div>
              <div className={`p-4 rounded-xl border text-center ${wpResult.proof_of_exposure.exposed_config_files?.length>0?"bg-orange-500/10 border-orange-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-orange-400">{wpResult.proof_of_exposure.exposed_config_files?.length||0}</div>
                <div className="text-[10px] text-muted-foreground mt-1">ملفات تكوين مكشوفة</div>
              </div>
              <div className={`p-4 rounded-xl border text-center ${wpResult.proof_of_exposure.lfi_proof?.length>0?"bg-yellow-500/10 border-yellow-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-yellow-400">{wpResult.proof_of_exposure.lfi_proof?.length||0}</div>
                <div className="text-[10px] text-muted-foreground mt-1">تسريب LFI مؤكد</div>
              </div>
              <div className={`p-4 rounded-xl border text-center ${wpResult.proof_of_exposure.ssrf_proof?.length>0?"bg-cyan-500/10 border-cyan-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-cyan-400">{wpResult.proof_of_exposure.ssrf_proof?.length||0}</div>
                <div className="text-[10px] text-muted-foreground mt-1">SSRF مؤكد</div>
              </div>
            </div>

            {/* Phase 1: Extracted Plaintext Secrets */}
            {wpResult.proof_of_exposure.extracted_plaintext_secrets?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-red-300 flex items-center gap-2"><Key className="w-4 h-4"/>المرحلة 1: الأسرار المستخرجة — نص صريح بدون إخفاء ({wpResult.proof_of_exposure.extracted_plaintext_secrets.length})</div>
              <div className="bg-red-500/5 border border-red-500/20 rounded-xl p-3">
                <div className="text-[10px] text-red-300/80 flex items-center gap-2 mb-2"><AlertTriangle className="w-3 h-3"/>جميع القيم معروضة بالكامل كدليل على التعرض الفعلي</div>
              </div>
              <div className="bg-black/40 rounded-xl p-4 max-h-[500px] overflow-y-auto space-y-2">
                {wpResult.proof_of_exposure.extracted_plaintext_secrets.map((s:any,i:number)=>(
                  <div key={i} className="flex flex-col gap-1 p-3 rounded-lg bg-red-500/5 border border-red-500/20 hover:border-red-500/40 transition-all cursor-pointer" onClick={()=>{navigator.clipboard.writeText(s.value);toast.success("تم نسخ القيمة");}}>
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-red-400">{s.type}</span>
                      <span className="text-[9px] text-muted-foreground bg-muted/20 px-2 py-0.5 rounded-full max-w-[300px] truncate">{s.source}</span>
                    </div>
                    <code className="text-[12px] text-red-200 font-mono break-all select-all">{s.value}</code>
                  </div>
                ))}
              </div>
            </div>}

            {/* Phase 2: Exposed Config Files */}
            {wpResult.proof_of_exposure.exposed_config_files?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-orange-300 flex items-center gap-2"><FileText className="w-4 h-4"/>المرحلة 2: ملفات التكوين المكشوفة ({wpResult.proof_of_exposure.exposed_config_files.length})</div>
              <div className="space-y-3">
                {wpResult.proof_of_exposure.exposed_config_files.map((cf:any,i:number)=>(
                  <div key={i} className="bg-orange-500/5 border border-orange-500/20 rounded-xl p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-bold text-orange-400">{cf.path}</span>
                        <span className="text-[9px] px-2 py-0.5 rounded-full bg-red-500/20 text-red-300 border border-red-500/30">HTTP {cf.status}</span>
                        <span className="text-[9px] text-muted-foreground">{cf.size} bytes</span>
                      </div>
                      <Button onClick={()=>{navigator.clipboard.writeText(cf.rawContent);toast.success("تم نسخ المحتوى الخام");}} variant="outline" size="sm" className="gap-1 text-[10px] border-orange-500/30 text-orange-300"><Copy className="w-3 h-3"/>نسخ الخام</Button>
                    </div>
                    {cf.parsedKeys?.length>0&&<div className="space-y-1">
                      <div className="text-[10px] font-semibold text-orange-300">المفاتيح الحساسة المستخرجة ({cf.parsedKeys.length}):</div>
                      <div className="bg-black/40 rounded-lg p-3 max-h-48 overflow-y-auto space-y-1">
                        {cf.parsedKeys.map((k:any,ki:number)=>(
                          <div key={ki} className="flex items-start gap-2 text-[11px] font-mono cursor-pointer hover:bg-orange-500/10 rounded p-1" onClick={()=>{navigator.clipboard.writeText(k.value);toast.success("تم نسخ القيمة");}}>
                            <span className="text-orange-400 font-bold shrink-0">{k.key}</span>
                            <span className="text-orange-200/60">=</span>
                            <span className="text-red-200 break-all select-all">{k.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>}
                    <details className="group">
                      <summary className="text-[10px] text-muted-foreground cursor-pointer hover:text-orange-300">عرض المحتوى الخام الكامل</summary>
                      <pre className="mt-2 bg-black/50 rounded-lg p-3 text-[10px] text-orange-200/70 font-mono whitespace-pre-wrap max-h-64 overflow-y-auto select-all">{cf.rawContent}</pre>
                    </details>
                  </div>
                ))}
              </div>
            </div>}

            {/* Phase 3: LFI Proof */}
            {wpResult.proof_of_exposure.lfi_proof?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-yellow-300 flex items-center gap-2"><AlertTriangle className="w-4 h-4"/>المرحلة 3: إثبات تسريب LFI — محتوى خام ({wpResult.proof_of_exposure.lfi_proof.length})</div>
              <div className="space-y-3">
                {wpResult.proof_of_exposure.lfi_proof.map((r:any,i:number)=>(
                  <div key={i} className="bg-yellow-500/5 border border-yellow-500/20 rounded-xl p-4 space-y-2">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-red-500/20 text-red-300 border border-red-500/30 font-bold">{r.leakType}</span>
                        <span className="text-[10px] text-yellow-300 font-mono">{r.payload}</span>
                      </div>
                      <Button onClick={()=>{navigator.clipboard.writeText(r.rawContent);toast.success("تم نسخ المحتوى المسرّب");}} variant="outline" size="sm" className="gap-1 text-[10px] border-yellow-500/30 text-yellow-300"><Copy className="w-3 h-3"/>نسخ</Button>
                    </div>
                    <div className="text-[10px] text-muted-foreground break-all">{r.url}</div>
                    <pre className="bg-black/50 rounded-lg p-3 text-[10px] text-yellow-200/80 font-mono whitespace-pre-wrap max-h-48 overflow-y-auto select-all">{r.rawContent}</pre>
                  </div>
                ))}
              </div>
            </div>}

            {/* Phase 4: SSRF Proof */}
            {wpResult.proof_of_exposure.ssrf_proof?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-cyan-300 flex items-center gap-2"><Database className="w-4 h-4"/>المرحلة 4: إثبات SSRF — بيانات السحابة ({wpResult.proof_of_exposure.ssrf_proof.length})</div>
              <div className="space-y-3">
                {wpResult.proof_of_exposure.ssrf_proof.map((r:any,i:number)=>(
                  <div key={i} className="bg-cyan-500/5 border border-cyan-500/20 rounded-xl p-4 space-y-2">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2">
                        <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${r.credentialsFound?"bg-red-500/20 text-red-300 border border-red-500/30":"bg-yellow-500/20 text-yellow-300 border border-yellow-500/30"}`}>{r.credentialsFound?"بيانات اعتماد!":"بيانات وصفية"}</span>
                        <span className="text-[10px] text-cyan-300 font-bold">{r.provider}</span>
                      </div>
                      <Button onClick={()=>{navigator.clipboard.writeText(r.rawContent);toast.success("تم نسخ البيانات");}} variant="outline" size="sm" className="gap-1 text-[10px] border-cyan-500/30 text-cyan-300"><Copy className="w-3 h-3"/>نسخ</Button>
                    </div>
                    <div className="text-[10px] text-muted-foreground break-all">{r.url}</div>
                    <pre className="bg-black/50 rounded-lg p-3 text-[10px] text-cyan-200/80 font-mono whitespace-pre-wrap max-h-48 overflow-y-auto select-all">{r.rawContent}</pre>
                  </div>
                ))}
              </div>
            </div>}

            {/* Phase 5.5: Active Secret Validation */}
            {wpResult.proof_of_exposure.secret_validations?.length>0&&<div className="space-y-3">
              <div className="text-sm font-semibold text-purple-300 flex items-center gap-2"><Shield className="w-4 h-4"/>التحقق الفعلي من الأسرار — Active Secret Validation ({wpResult.proof_of_exposure.secret_validations.length})</div>
              {/* Summary cards */}
              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                <div className="p-3 rounded-xl border text-center bg-muted/10 border-border/30">
                  <div className="text-2xl font-bold text-purple-400">{wpResult.proof_of_exposure.totalValidated||0}</div>
                  <div className="text-[10px] text-muted-foreground">تم فحصه</div>
                </div>
                <div className={`p-3 rounded-xl border text-center ${wpResult.proof_of_exposure.validSecrets>0?"bg-red-500/10 border-red-500/40":"bg-muted/10 border-border/30"}`}>
                  <div className="text-2xl font-bold text-red-400">{wpResult.proof_of_exposure.validSecrets||0}</div>
                  <div className="text-[10px] text-muted-foreground">صالح (خطر!)</div>
                </div>
                <div className="p-3 rounded-xl border text-center bg-muted/10 border-border/30">
                  <div className="text-2xl font-bold text-emerald-400">{wpResult.proof_of_exposure.invalidSecrets||0}</div>
                  <div className="text-[10px] text-muted-foreground">غير صالح</div>
                </div>
                <div className="p-3 rounded-xl border text-center bg-muted/10 border-border/30">
                  <div className="text-2xl font-bold text-yellow-400">{wpResult.proof_of_exposure.secret_validations.filter((v:any)=>v.status==="expired").length}</div>
                  <div className="text-[10px] text-muted-foreground">منتهي</div>
                </div>
                <div className="p-3 rounded-xl border text-center bg-muted/10 border-border/30">
                  <div className="text-2xl font-bold text-orange-400">{wpResult.proof_of_exposure.secret_validations.filter((v:any)=>v.status==="partial").length}</div>
                  <div className="text-[10px] text-muted-foreground">جزئي</div>
                </div>
              </div>
              {/* Validation details */}
              <div className="space-y-3">
                {wpResult.proof_of_exposure.secret_validations.map((v:any,i:number)=>(
                  <div key={i} className={`border rounded-xl p-4 space-y-3 ${v.status==="valid"?"bg-red-500/5 border-red-500/30":v.status==="invalid"?"bg-emerald-500/5 border-emerald-500/20":v.status==="expired"?"bg-yellow-500/5 border-yellow-500/20":v.status==="partial"?"bg-orange-500/5 border-orange-500/20":"bg-gray-500/5 border-gray-500/20"}`}>
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold border ${v.status==="valid"?"bg-red-500/20 text-red-300 border-red-500/30":v.status==="invalid"?"bg-emerald-500/20 text-emerald-300 border-emerald-500/30":v.status==="expired"?"bg-yellow-500/20 text-yellow-300 border-yellow-500/30":v.status==="partial"?"bg-orange-500/20 text-orange-300 border-orange-500/30":"bg-gray-500/20 text-gray-300 border-gray-500/30"}`}>{v.status==="valid"?"🔴 صالح — خطر!":v.status==="invalid"?"✅ غير صالح":v.status==="expired"?"⏰ منتهي":v.status==="partial"?"🟠 جزئي":"❓ غير محدد"}</span>
                        <span className="text-[11px] text-purple-300 font-bold">{v.service}</span>
                        <span className="text-[10px] text-muted-foreground">{v.type}</span>
                      </div>
                      <Button onClick={()=>{navigator.clipboard.writeText(JSON.stringify(v,null,2));toast.success("تم نسخ نتيجة التحقق");}} variant="outline" size="sm" className="gap-1 text-[10px] border-purple-500/30 text-purple-300"><Copy className="w-3 h-3"/>نسخ</Button>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <div className="text-[10px] text-muted-foreground">🔑 القيمة:</div>
                        <div className="text-[11px] font-mono text-white bg-black/30 rounded px-2 py-1 break-all select-all">{v.value}</div>
                      </div>
                      <div className="space-y-1">
                        <div className="text-[10px] text-muted-foreground">📍 المصدر:</div>
                        <div className="text-[11px] text-purple-200 break-all">{v.source}</div>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="text-[10px] text-muted-foreground">🧪 إثبات الاستغلال:</div>
                      <div className={`text-[11px] font-bold ${v.status==="valid"?"text-red-300":v.status==="invalid"?"text-emerald-300":"text-yellow-300"}`}>{v.liveProof}</div>
                    </div>
                    <div className="space-y-1">
                      <div className="text-[10px] text-muted-foreground">🔐 مستوى الوصول:</div>
                      <div className="text-[11px] text-white">{v.accessLevel}</div>
                    </div>
                    {v.httpStatus&&<div className="text-[10px] text-muted-foreground">📡 HTTP Status: <span className={`font-bold ${v.httpStatus===200?"text-red-300":v.httpStatus===401?"text-emerald-300":"text-yellow-300"}`}>{v.httpStatus}</span></div>}
                    {v.responseSnippet&&<div className="space-y-1">
                      <div className="text-[10px] text-muted-foreground">📄 رد الخادم:</div>
                      <pre className="bg-black/50 rounded-lg p-3 text-[10px] text-purple-200/80 font-mono whitespace-pre-wrap max-h-40 overflow-y-auto select-all">{v.responseSnippet}</pre>
                    </div>}
                    {v.extractedData&&<div className="space-y-1">
                      <div className="text-[10px] text-muted-foreground">📦 البيانات المستخرجة:</div>
                      <pre className="bg-black/50 rounded-lg p-3 text-[10px] text-red-200/80 font-mono whitespace-pre-wrap max-h-48 overflow-y-auto select-all">{JSON.stringify(v.extractedData,null,2)}</pre>
                    </div>}
                    <div className="text-[9px] text-muted-foreground/50">⏱️ {v.testedAt}</div>
                  </div>
                ))}
              </div>
            </div>}

            {/* No findings */}
            {wpResult.proof_of_exposure.totalExposures===0&&(!wpResult.proof_of_exposure.secret_validations||wpResult.proof_of_exposure.secret_validations.length===0)&&<div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-5 text-center">
              <div className="text-lg font-bold text-emerald-400">لم يتم تأكيد أي تسريبات فعلية</div>
              <div className="text-sm text-muted-foreground mt-1">جميع ملفات التكوين محمية — لم يتم كشف أسرار نص صريح — لا تسريبات LFI أو SSRF</div>
            </div>}
          </div>}

          {/* ══ ACTIVE SERVER EXPLOITATION — Backend Exposure & Fuzzing ══ */}
          {wpShowBackendExposures&&wpResult.backendExposures&&<div className="bg-gradient-to-r from-rose-900/40 via-red-900/30 to-orange-900/40 border-2 border-rose-500/50 rounded-2xl p-5 space-y-5">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-rose-300 flex items-center gap-2"><Flame className="w-5 h-5"/>استغلال الخادم المتقدم — Active Server Exploitation</h3>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(wpResult.backendExposures,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`backend-exposures-${Date.now()}.json`;a.click();URL.revokeObjectURL(url);}} variant="outline" size="sm" className="gap-1 text-[10px] border-rose-500/30 text-rose-300"><Download className="w-3 h-3"/>تصدير</Button>
              </div>
            </div>

            {/* Summary Cards */}
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <div className={`p-4 rounded-xl border text-center ${wpResult.backendExposures.totalBackendExposures>0?"bg-rose-500/10 border-rose-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-rose-400">{wpResult.backendExposures.totalBackendExposures||0}</div>
                <div className="text-[10px] text-muted-foreground">إجمالي الاكتشافات</div>
              </div>
              <div className={`p-4 rounded-xl border text-center ${wpResult.backendExposures.forcedBrowsing?.exposed>0?"bg-red-500/10 border-red-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-red-400">{wpResult.backendExposures.forcedBrowsing?.exposed||0}</div>
                <div className="text-[10px] text-muted-foreground">Forced Browsing</div>
                <div className="text-[9px] text-red-300/60">من {wpResult.backendExposures.forcedBrowsing?.totalProbed||0} مسار</div>
              </div>
              <div className={`p-4 rounded-xl border text-center ${wpResult.backendExposures.lfiFuzzing?.confirmed>0?"bg-orange-500/10 border-orange-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-orange-400">{wpResult.backendExposures.lfiFuzzing?.confirmed||0}</div>
                <div className="text-[10px] text-muted-foreground">LFI Fuzzing</div>
                <div className="text-[9px] text-orange-300/60">{wpResult.backendExposures.lfiFuzzing?.targetsFound||0} هدف</div>
              </div>
              <div className={`p-4 rounded-xl border text-center ${wpResult.backendExposures.ssrfMetadata?.confirmed>0?"bg-cyan-500/10 border-cyan-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-cyan-400">{wpResult.backendExposures.ssrfMetadata?.confirmed||0}</div>
                <div className="text-[10px] text-muted-foreground">SSRF Metadata</div>
                <div className="text-[9px] text-cyan-300/60">{wpResult.backendExposures.ssrfMetadata?.targetsFound||0} هدف</div>
              </div>
              <div className={`p-4 rounded-xl border text-center ${wpResult.backendExposures.totalSecretsFromBackend>0?"bg-yellow-500/10 border-yellow-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-3xl font-bold text-yellow-400">{wpResult.backendExposures.totalSecretsFromBackend||0}</div>
                <div className="text-[10px] text-muted-foreground">أسرار مستخرجة</div>
              </div>
            </div>

            {/* Backend Exposure Results */}
            {wpResult.backendExposures.results?.length>0?<div className="space-y-4">
              {/* Forced Browsing Results */}
              {wpResult.backendExposures.results.filter((e:any)=>e.vector==="forced_browsing").length>0&&<div className="space-y-2">
                <div className="text-sm font-semibold text-red-300 flex items-center gap-2"><Search className="w-4 h-4"/>Forced Browsing — ملفات سرية مكشوفة ({wpResult.backendExposures.results.filter((e:any)=>e.vector==="forced_browsing").length})</div>
                <div className="grid gap-3">
                  {wpResult.backendExposures.results.filter((e:any)=>e.vector==="forced_browsing").map((e:any,i:number)=>(
                    <div key={`fb-${i}`} className="bg-red-500/5 border border-red-500/20 rounded-xl p-4 space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded-full bg-red-500/20 text-red-300 text-[10px] font-bold uppercase">CRITICAL</span>
                          <span className="text-[11px] text-red-200 font-bold">{e.attackVector}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-[9px] text-muted-foreground">{e.responseSize} bytes</span>
                          <Button onClick={()=>{navigator.clipboard.writeText(e.rawContent);toast.success("تم نسخ المحتوى");}} variant="outline" size="sm" className="gap-1 text-[10px] border-red-500/30 text-red-300"><Copy className="w-3 h-3"/>نسخ</Button>
                        </div>
                      </div>
                      <div className="text-[10px] text-muted-foreground break-all font-mono">{e.url}</div>
                      {e.extractedSecrets?.length>0&&<div className="space-y-1">
                        <div className="text-[10px] text-red-300 font-semibold">الأسرار المستخرجة ({e.extractedSecrets.length}):</div>
                        <div className="bg-black/40 rounded-lg p-2 space-y-0.5">
                          {e.extractedSecrets.map((s:any,j:number)=>(
                            <div key={j} className="flex items-center gap-2 text-[10px]"><span className="text-red-400 font-mono font-bold">{s.key}</span><span className="text-muted-foreground">=</span><span className="text-white font-mono break-all select-all">{s.value}</span></div>
                          ))}
                        </div>
                      </div>}
                      <details className="group">
                        <summary className="text-[10px] text-muted-foreground cursor-pointer hover:text-white">عرض المحتوى الخام</summary>
                        <pre className="bg-black/50 rounded-lg p-3 text-[10px] text-red-200/80 font-mono whitespace-pre-wrap max-h-48 overflow-y-auto select-all mt-1">{e.rawContent}</pre>
                      </details>
                    </div>
                  ))}
                </div>
              </div>}

              {/* LFI Fuzzing Results */}
              {wpResult.backendExposures.results.filter((e:any)=>e.vector==="lfi_fuzz").length>0&&<div className="space-y-2">
                <div className="text-sm font-semibold text-orange-300 flex items-center gap-2"><AlertTriangle className="w-4 h-4"/>LFI Parameter Fuzzing — تسريبات ملفات ({wpResult.backendExposures.results.filter((e:any)=>e.vector==="lfi_fuzz").length})</div>
                <div className="grid gap-3">
                  {wpResult.backendExposures.results.filter((e:any)=>e.vector==="lfi_fuzz").map((e:any,i:number)=>(
                    <div key={`lfi-${i}`} className="bg-orange-500/5 border border-orange-500/20 rounded-xl p-4 space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-300 text-[10px] font-bold uppercase">CRITICAL</span>
                          <span className="text-[11px] text-orange-200 font-bold">{e.attackVector}</span>
                        </div>
                        <Button onClick={()=>{navigator.clipboard.writeText(e.rawContent);toast.success("تم نسخ المحتوى");}} variant="outline" size="sm" className="gap-1 text-[10px] border-orange-500/30 text-orange-300"><Copy className="w-3 h-3"/>نسخ</Button>
                      </div>
                      <div className="text-[10px] text-muted-foreground break-all font-mono">{e.url}</div>
                      <div className="text-[10px] text-orange-200">Payload: <span className="font-mono font-bold">{e.payload}</span></div>
                      {e.extractedSecrets?.length>0&&<div className="space-y-1">
                        <div className="text-[10px] text-orange-300 font-semibold">البيانات المسربة ({e.extractedSecrets.length}):</div>
                        <div className="bg-black/40 rounded-lg p-2 space-y-0.5">
                          {e.extractedSecrets.map((s:any,j:number)=>(
                            <div key={j} className="flex items-center gap-2 text-[10px]"><span className="text-orange-400 font-mono font-bold">{s.key}</span><span className="text-muted-foreground">=</span><span className="text-white font-mono break-all select-all">{s.value}</span></div>
                          ))}
                        </div>
                      </div>}
                      <details className="group">
                        <summary className="text-[10px] text-muted-foreground cursor-pointer hover:text-white">عرض المحتوى الخام</summary>
                        <pre className="bg-black/50 rounded-lg p-3 text-[10px] text-orange-200/80 font-mono whitespace-pre-wrap max-h-48 overflow-y-auto select-all mt-1">{e.rawContent}</pre>
                      </details>
                    </div>
                  ))}
                </div>
              </div>}

              {/* SSRF Metadata Results */}
              {wpResult.backendExposures.results.filter((e:any)=>e.vector==="ssrf_metadata").length>0&&<div className="space-y-2">
                <div className="text-sm font-semibold text-cyan-300 flex items-center gap-2"><Globe className="w-4 h-4"/>SSRF Cloud Metadata — بيانات اعتماد سحابية ({wpResult.backendExposures.results.filter((e:any)=>e.vector==="ssrf_metadata").length})</div>
                <div className="grid gap-3">
                  {wpResult.backendExposures.results.filter((e:any)=>e.vector==="ssrf_metadata").map((e:any,i:number)=>(
                    <div key={`ssrf-${i}`} className="bg-cyan-500/5 border border-cyan-500/20 rounded-xl p-4 space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 text-[10px] font-bold uppercase">CRITICAL</span>
                          <span className="text-[11px] text-cyan-200 font-bold">{e.attackVector}</span>
                        </div>
                        <Button onClick={()=>{navigator.clipboard.writeText(e.rawContent);toast.success("تم نسخ المحتوى");}} variant="outline" size="sm" className="gap-1 text-[10px] border-cyan-500/30 text-cyan-300"><Copy className="w-3 h-3"/>نسخ</Button>
                      </div>
                      <div className="text-[10px] text-muted-foreground break-all font-mono">{e.url}</div>
                      {e.extractedSecrets?.length>0&&<div className="space-y-1">
                        <div className="text-[10px] text-cyan-300 font-semibold">بيانات الاعتماد المسروقة ({e.extractedSecrets.length}):</div>
                        <div className="bg-black/40 rounded-lg p-2 space-y-0.5">
                          {e.extractedSecrets.map((s:any,j:number)=>(
                            <div key={j} className="flex items-center gap-2 text-[10px]"><span className="text-cyan-400 font-mono font-bold">{s.key}</span><span className="text-muted-foreground">=</span><span className="text-white font-mono break-all select-all">{s.value}</span></div>
                          ))}
                        </div>
                      </div>}
                      <details className="group">
                        <summary className="text-[10px] text-muted-foreground cursor-pointer hover:text-white">عرض المحتوى الخام</summary>
                        <pre className="bg-black/50 rounded-lg p-3 text-[10px] text-cyan-200/80 font-mono whitespace-pre-wrap max-h-48 overflow-y-auto select-all mt-1">{e.rawContent}</pre>
                      </details>
                    </div>
                  ))}
                </div>
              </div>}
            </div>
            :<div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-5 text-center">
              <div className="text-lg font-bold text-emerald-400">لم يتم العثور على أي تعرضات في الخادم الخلفي</div>
              <div className="text-sm text-muted-foreground mt-1">تم فحص {wpResult.backendExposures.forcedBrowsing?.totalProbed||0} مسار + {wpResult.backendExposures.lfiFuzzing?.totalPayloads||0} payload LFI + {wpResult.backendExposures.ssrfMetadata?.totalPayloads||0} payload SSRF — لا تسريبات</div>
            </div>}
          </div>}

          {/* ══ HEADLESS BROWSER ENGINE RESULTS ══ */}
          {wpShowBrowser&&wpResult.headlessBrowser&&<div className="bg-gradient-to-r from-cyan-900/40 via-blue-900/30 to-indigo-900/40 border-2 border-cyan-500/50 rounded-2xl p-5 space-y-5">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-cyan-300 flex items-center gap-2"><Monitor className="w-5 h-5"/>محرك المتصفح الحقيقي — Headless Browser Engine v14.0</h3>
              <Button onClick={()=>{const blob=new Blob([JSON.stringify(wpResult.headlessBrowser,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`browser-intel-${Date.now()}.json`;a.click();URL.revokeObjectURL(url);}} variant="outline" size="sm" className="gap-1 text-[10px] border-cyan-500/30 text-cyan-300"><Download className="w-3 h-3"/>تصدير</Button>
            </div>

            {/* Browser Status Cards */}
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <div className={`p-3 rounded-xl border text-center ${wpResult.headlessBrowser.enabled?"bg-cyan-500/10 border-cyan-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-2xl font-bold text-cyan-400">{wpResult.headlessBrowser.enabled?"فعّال":"غير متوفر"}</div>
                <div className="text-[10px] text-muted-foreground mt-1">حالة المتصفح</div>
              </div>
              <div className={`p-3 rounded-xl border text-center ${wpResult.headlessBrowser.wafBypassed?"bg-green-500/10 border-green-500/40":"bg-muted/10 border-border/30"}`}>
                <div className="text-2xl font-bold text-green-400">{wpResult.headlessBrowser.wafBypassed?"تم التجاوز ✅":"لا WAF"}</div>
                <div className="text-[10px] text-muted-foreground mt-1">تجاوز WAF</div>
              </div>
              <div className="p-3 rounded-xl border bg-blue-500/10 border-blue-500/40 text-center">
                <div className="text-2xl font-bold text-blue-400">{wpResult.headlessBrowser.networkRequestsCaptured}</div>
                <div className="text-[10px] text-muted-foreground mt-1">طلبات ملتقطة</div>
              </div>
              <div className="p-3 rounded-xl border bg-purple-500/10 border-purple-500/40 text-center">
                <div className="text-2xl font-bold text-purple-400">{wpResult.headlessBrowser.windowVarsExtracted}</div>
                <div className="text-[10px] text-muted-foreground mt-1">متغيرات مستخرجة</div>
              </div>
              <div className="p-3 rounded-xl border bg-indigo-500/10 border-indigo-500/40 text-center">
                <div className="text-2xl font-bold text-indigo-400">{wpResult.headlessBrowser.apiEndpointsDiscovered?.length||0}</div>
                <div className="text-[10px] text-muted-foreground mt-1">نقاط API</div>
              </div>
            </div>

            {/* Window Variables */}
            {wpResult.headlessBrowser.windowVars&&Object.keys(wpResult.headlessBrowser.windowVars).length>0&&<div className="bg-black/40 rounded-xl p-4 space-y-2">
              <h4 className="text-sm font-bold text-cyan-300">المتغيرات المكتشفة في ذاكرة المتصفح (window.*)</h4>
              <div className="space-y-1 max-h-[300px] overflow-y-auto">
                {Object.entries(wpResult.headlessBrowser.windowVars).map(([key,val]:any,i:number)=>(
                  <div key={i} className="flex items-start gap-2 p-2 bg-cyan-500/5 rounded border border-cyan-500/20 text-[11px]">
                    <span className="text-cyan-400 font-mono font-bold shrink-0">{key}:</span>
                    <span className="text-white/80 font-mono break-all">{typeof val==="object"?JSON.stringify(val,null,1).slice(0,300):String(val)}</span>
                    <button onClick={()=>{navigator.clipboard.writeText(typeof val==="object"?JSON.stringify(val):String(val));toast.success("تم النسخ");}} className="shrink-0 text-cyan-400 hover:text-cyan-200"><Copy className="w-3 h-3"/></button>
                  </div>
                ))}
              </div>
            </div>}

            {/* API Endpoints */}
            {wpResult.headlessBrowser.apiEndpointsDiscovered?.length>0&&<div className="bg-black/40 rounded-xl p-4 space-y-2">
              <h4 className="text-sm font-bold text-blue-300">نقاط API المكتشفة (Network Interception)</h4>
              <div className="space-y-1 max-h-[200px] overflow-y-auto">
                {wpResult.headlessBrowser.apiEndpointsDiscovered.map((ep:any,i:number)=>(
                  <div key={i} className="flex items-center gap-2 p-1.5 bg-blue-500/5 rounded border border-blue-500/20 text-[11px]">
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${ep.method==="GET"?"bg-green-500/20 text-green-400":"bg-orange-500/20 text-orange-400"}`}>{ep.method}</span>
                    <span className="text-white/80 font-mono break-all">{ep.url}</span>
                    {ep.hasBody&&<span className="text-yellow-400 text-[9px]">[+Body]</span>}
                  </div>
                ))}
              </div>
            </div>}

            {/* Intercepted JSON Responses */}
            {wpResult.headlessBrowser.interceptedResponses?.length>0&&<div className="bg-black/40 rounded-xl p-4 space-y-2">
              <h4 className="text-sm font-bold text-purple-300">استجابات API الملتقطة (JSON)</h4>
              <div className="space-y-1 max-h-[200px] overflow-y-auto">
                {wpResult.headlessBrowser.interceptedResponses.map((r:any,i:number)=>(
                  <div key={i} className="p-2 bg-purple-500/5 rounded border border-purple-500/20 text-[11px]">
                    <div className="flex items-center gap-2">
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${r.status<300?"bg-green-500/20 text-green-400":"bg-red-500/20 text-red-400"}`}>{r.status}</span>
                      <span className="text-white/70 font-mono break-all text-[10px]">{r.url}</span>
                    </div>
                    <pre className="text-[10px] text-white/60 mt-1 font-mono whitespace-pre-wrap">{r.bodyPreview}</pre>
                  </div>
                ))}
              </div>
            </div>}

            {/* Console Messages */}
            {wpResult.headlessBrowser.consoleMessages?.length>0&&<div className="bg-black/40 rounded-xl p-4 space-y-2">
              <h4 className="text-sm font-bold text-yellow-300">رسائل الكونسول</h4>
              <div className="space-y-0.5 max-h-[150px] overflow-y-auto">
                {wpResult.headlessBrowser.consoleMessages.map((m:string,i:number)=>(
                  <div key={i} className="text-[10px] font-mono text-white/60 p-1">{m}</div>
                ))}
              </div>
            </div>}

            {!wpResult.headlessBrowser.enabled&&<div className="bg-cyan-500/10 border border-cyan-500/30 rounded-xl p-5 text-center">
              <div className="text-lg font-bold text-cyan-400">المتصفح الحقيقي غير متوفر</div>
              <div className="text-sm text-muted-foreground mt-1">يتطلب تثبيت Chromium في بيئة التشغيل — استُخدم محرك HTTP فقط</div>
            </div>}
          </div>}

          {/* ══ DEVELOPER WARNING MESSAGE ══ */}
          {wpShowDevMsg&&<div className="bg-gradient-to-r from-yellow-900/40 to-red-900/40 border-2 border-yellow-500/50 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-yellow-300 flex items-center gap-2"><AlertTriangle className="w-5 h-5"/>رسالة إلى المبرمج / المطوّر</h3>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{
                  const msg=wpResult.developerMessage||buildDeveloperMessageFallback(wpResult);
                  const blob=new Blob([msg],{type:"text/plain;charset=utf-8"});
                  const url=URL.createObjectURL(blob);
                  const a=document.createElement("a");a.href=url;a.download=`developer-warning-${Date.now()}.txt`;a.click();URL.revokeObjectURL(url);
                }} variant="outline" size="sm" className="gap-1 text-[10px] border-yellow-500/30 text-yellow-300"><Download className="w-3 h-3"/>تحميل الرسالة</Button>
                <Button onClick={()=>{
                  const msg=wpResult.developerMessage||buildDeveloperMessageFallback(wpResult);
                  navigator.clipboard.writeText(msg);toast.success("تم نسخ رسالة المبرمج");
                }} variant="outline" size="sm" className="gap-1 text-[10px] border-yellow-500/30 text-yellow-300"><Copy className="w-3 h-3"/>نسخ</Button>
              </div>
            </div>
            <div className="bg-black/30 border border-yellow-500/20 rounded-2xl p-5 max-h-[600px] overflow-y-auto">
              <pre className="whitespace-pre-wrap text-[12px] text-yellow-100/90 leading-relaxed font-mono" dir="rtl">{wpResult.developerMessage||buildDeveloperMessageFallback(wpResult)}</pre>
            </div>
          </div>}

          {/* ══ WEBSITE CLONE RESULT ══ */}
          {cloneResult&&<div className="bg-gradient-to-r from-emerald-900/30 to-teal-900/30 border-2 border-emerald-500/40 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <h3 className="text-lg font-bold text-emerald-300 flex items-center gap-2"><Layers className="w-5 h-5"/>نتائج استنساخ الموقع — Website Clone</h3>
              <div className="flex items-center gap-2">
                <Button onClick={downloadClonedHtml} variant="outline" size="sm" className="gap-2 border-emerald-500/30 text-emerald-300"><Download className="w-4 h-4"/>تحميل النسخة (HTML)</Button>
                <Button onClick={()=>setCloneResult(null)} variant="outline" size="sm" className="gap-2 border-red-500/30 text-red-300"><X className="w-4 h-4"/>إغلاق</Button>
              </div>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl text-center border bg-emerald-500/10 border-emerald-500/30">
                <div className="text-2xl font-bold text-emerald-300">{cloneResult.totalFiles}</div>
                <div className="text-[10px] text-muted-foreground">ملفات مستنسخة</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-teal-500/10 border-teal-500/30">
                <div className="text-2xl font-bold text-teal-300">{cloneResult.totalSizeFormatted}</div>
                <div className="text-[10px] text-muted-foreground">الحجم الكلي</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-cyan-500/10 border-cyan-500/30">
                <div className="text-2xl font-bold text-cyan-300">{cloneResult.technologies?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">تقنيات مكتشفة</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-blue-500/10 border-blue-500/30">
                <div className="text-2xl font-bold text-blue-300">{cloneResult.files?.filter((f:any)=>f.type==="js").length||0}</div>
                <div className="text-[10px] text-muted-foreground">ملفات JavaScript</div>
              </div>
            </div>
            {cloneResult.technologies?.length>0&&<div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-muted-foreground">التقنيات:</span>
              {cloneResult.technologies.map((t:string,i:number)=><span key={i} className="text-[11px] px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">{t}</span>)}
            </div>}
            <div className="space-y-1 max-h-60 overflow-y-auto">
              <div className="text-sm font-semibold text-emerald-300 mb-2">الملفات المستنسخة:</div>
              {cloneResult.files?.map((f:any,i:number)=>(
                <div key={i} className="flex items-center justify-between bg-muted/10 rounded-lg px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${f.type==="html"?"bg-orange-400":f.type==="js"?"bg-yellow-400":f.type==="css"?"bg-blue-400":f.type==="font"?"bg-purple-400":f.type==="image"?"bg-green-400":"bg-gray-400"}`}/>
                    <span className="font-mono text-muted-foreground">{f.path}</span>
                  </div>
                  <span className="text-muted-foreground">{f.size>1024?(f.size/1024).toFixed(1)+" KB":f.size+" B"}</span>
                </div>
              ))}
            </div>
            <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-4 text-center">
              <p className="text-sm text-emerald-200 font-semibold">تم استنساخ الموقع بنجاح — هذا يثبت أن واجهة الموقع الأمامية (HTML/CSS/JS) قابلة للنسخ الكامل من قبل أي مهاجم</p>
              <p className="text-xs text-muted-foreground mt-1">التاريخ: {new Date(cloneResult.clonedAt).toLocaleString("ar-EG")} · الموقع: {cloneResult.url}</p>
            </div>
          </div>}

          {/* ══ DEEP VULNERABILITY SCAN RESULTS (v11.0 Enhanced) ══ */}
          {wpResult.deepScan&&(wpResult.deepScan.totalVulns>0||wpResult.deepScan.subdomains?.length>0||wpResult.crawler?.pagesDiscovered>0||wpResult.cookieAnalysis?.totalCookies>0||wpResult.domXss?.totalSinks>0)&&<div className="bg-gradient-to-r from-red-900/30 to-purple-900/30 border-2 border-red-500/40 rounded-2xl p-5 space-y-4">
            <h3 className="text-lg font-bold text-red-300 flex items-center gap-2"><Scan className="w-5 h-5"/>نتائج الفحص العميق v11.0 — Enhanced Deep Scan</h3>
            {/* Summary grid */}
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-2">
              <div className={`p-3 rounded-xl text-center border ${wpResult.deepScan.criticalVulns>0?"bg-red-500/20 border-red-500/40":"bg-muted/10 border-muted/20"}`}>
                <div className="text-2xl font-bold text-red-400">{wpResult.deepScan.criticalVulns||0}</div>
                <div className="text-[10px] text-muted-foreground">حرج</div>
              </div>
              <div className={`p-3 rounded-xl text-center border ${wpResult.deepScan.highVulns>0?"bg-yellow-500/20 border-yellow-500/40":"bg-muted/10 border-muted/20"}`}>
                <div className="text-2xl font-bold text-yellow-400">{wpResult.deepScan.highVulns||0}</div>
                <div className="text-[10px] text-muted-foreground">عالي</div>
              </div>
              <div className={`p-3 rounded-xl text-center border ${(wpResult.deepScan.mediumVulns||0)>0?"bg-orange-500/20 border-orange-500/40":"bg-muted/10 border-muted/20"}`}>
                <div className="text-2xl font-bold text-orange-400">{wpResult.deepScan.mediumVulns||0}</div>
                <div className="text-[10px] text-muted-foreground">متوسط</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-purple-500/10 border-purple-500/20">
                <div className="text-2xl font-bold text-purple-300">{wpResult.deepScan.totalVulns||0}</div>
                <div className="text-[10px] text-muted-foreground">إجمالي</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-cyan-500/10 border-cyan-500/20">
                <div className="text-2xl font-bold text-cyan-300">{wpResult.crawler?.pagesDiscovered||0}</div>
                <div className="text-[10px] text-muted-foreground">صفحات</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-blue-500/10 border-blue-500/20">
                <div className="text-2xl font-bold text-blue-300">{wpResult.crawler?.formsDiscovered||0}</div>
                <div className="text-[10px] text-muted-foreground">نماذج</div>
              </div>
            </div>
            {/* Detailed breakdown */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px]">
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-red-300">SQLi (Forms):</span> <span className="font-bold text-red-400">{wpResult.deepScan.formSqliCount||0}</span></div>
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-yellow-300">XSS (Forms):</span> <span className="font-bold text-yellow-400">{wpResult.deepScan.formXssCount||0}</span></div>
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-red-300">SSTI:</span> <span className="font-bold text-red-400">{wpResult.deepScan.sstiCount||0}</span></div>
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-red-300">CmdI:</span> <span className="font-bold text-red-400">{wpResult.deepScan.cmdInjectionCount||0}</span></div>
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-red-300">Blind SQLi:</span> <span className="font-bold text-red-400">{wpResult.deepScan.blindSqliCount||0}</span></div>
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-purple-300">DOM XSS:</span> <span className="font-bold text-purple-400">{wpResult.domXss?.totalSinks||0}</span></div>
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-orange-300">Cookies:</span> <span className="font-bold text-orange-400">{wpResult.cookieAnalysis?.insecureCookies||0}/{wpResult.cookieAnalysis?.totalCookies||0}</span></div>
              <div className="bg-black/30 rounded-lg p-2 border border-muted/10"><span className="text-cyan-300">WAF:</span> <span className="font-bold text-cyan-400">{wpResult.wafDetection||"لا يوجد"}</span></div>
            </div>
            {/* Vulnerabilities list */}
            {wpResult.deepScan.vulnerabilities?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-red-300">الثغرات المكتشفة ({wpResult.deepScan.vulnerabilities.length}):</div>
              <div className="bg-black/40 rounded-xl p-4 space-y-2 max-h-[400px] overflow-y-auto">
                {wpResult.deepScan.vulnerabilities.map((v:any,i:number)=>(
                  <div key={i} className={`p-3 rounded-lg border ${v.severity==="critical"?"bg-red-500/10 border-red-500/30":v.severity==="high"?"bg-yellow-500/10 border-yellow-500/30":"bg-orange-500/10 border-orange-500/30"}`}>
                    <div className="flex items-center justify-between mb-1">
                      <span className={`text-[11px] px-2 py-0.5 rounded-full font-bold ${v.severity==="critical"?"bg-red-500/30 text-red-300":v.severity==="high"?"bg-yellow-500/30 text-yellow-300":"bg-orange-500/30 text-orange-300"}`}>{v.severity.toUpperCase()}</span>
                      <span className="text-[11px] font-bold text-purple-300">{v.type}</span>
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-1">URL: <code className="text-red-200 text-[10px] break-all">{v.url}</code></div>
                    {v.method&&<div className="text-[11px] text-muted-foreground">Method: <code className="text-blue-200 text-[10px]">{v.method}</code></div>}
                    {v.param&&<div className="text-[11px] text-muted-foreground">Param: <code className="text-cyan-200 text-[10px]">{v.param}</code></div>}
                    <div className="text-[11px] text-muted-foreground">Payload: <code className="text-yellow-200 text-[10px] break-all">{v.payload}</code></div>
                    <div className="text-[11px] text-muted-foreground">الدليل: <span className="text-green-300">{v.evidence}</span></div>
                  </div>
                ))}
              </div>
            </div>}
            {/* Auth weaknesses */}
            {wpResult.authWeaknesses?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-red-300 flex items-center gap-2"><Lock className="w-4 h-4"/>نقاط ضعف المصادقة ({wpResult.authWeaknesses.length})</div>
              <div className="bg-black/40 rounded-xl p-4 space-y-2 max-h-[200px] overflow-y-auto">
                {wpResult.authWeaknesses.map((a:any,i:number)=>(
                  <div key={i} className={`p-3 rounded-lg border ${a.severity==="critical"?"bg-red-500/10 border-red-500/30":"bg-yellow-500/10 border-yellow-500/30"}`}>
                    <div className="flex items-center justify-between mb-1">
                      <span className={`text-[11px] px-2 py-0.5 rounded-full font-bold ${a.severity==="critical"?"bg-red-500/30 text-red-300":"bg-yellow-500/30 text-yellow-300"}`}>{a.severity.toUpperCase()}</span>
                      <span className="text-[11px] font-bold text-orange-300">{a.type}</span>
                    </div>
                    <div className="text-[11px] text-muted-foreground">{a.detail}</div>
                    <div className="text-[11px] text-muted-foreground">URL: <code className="text-red-200 text-[10px]">{a.url}</code></div>
                  </div>
                ))}
              </div>
            </div>}
            {/* Info disclosures */}
            {wpResult.infoDisclosures?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-orange-300 flex items-center gap-2"><AlertTriangle className="w-4 h-4"/>تسريب المعلومات ({wpResult.infoDisclosures.length})</div>
              <div className="bg-black/40 rounded-xl p-4 space-y-2 max-h-[200px] overflow-y-auto">
                {wpResult.infoDisclosures.map((d:any,i:number)=>(
                  <div key={i} className="p-2 rounded-lg bg-orange-500/10 border border-orange-500/20 text-[11px]">
                    <span className="font-bold text-orange-300">{d.type}</span> — <code className="text-muted-foreground text-[10px]">{d.url}</code>
                    <div className="text-muted-foreground mt-1">{d.detail?.slice(0,200)}</div>
                  </div>
                ))}
              </div>
            </div>}
            {/* HTTP Methods */}
            {wpResult.httpMethods?.filter((m:any)=>m.sensitive).length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-yellow-300">HTTP Methods خطيرة مسموحة:</div>
              <div className="bg-black/40 rounded-xl p-3 space-y-1">
                {wpResult.httpMethods.filter((m:any)=>m.sensitive).map((m:any,i:number)=>(
                  <div key={i} className="text-[11px] p-2 rounded bg-yellow-500/10 border border-yellow-500/20">
                    <span className="font-bold text-yellow-300">{m.method}</span> <code className="text-muted-foreground">{m.url}</code> — HTTP {m.status}
                  </div>
                ))}
              </div>
            </div>}
            {/* Subdomains */}
            {wpResult.deepScan.subdomains?.length>0&&<div className="space-y-2">
              <div className="text-sm font-semibold text-cyan-300 flex items-center gap-2"><Globe className="w-4 h-4"/>النطاقات الفرعية النشطة ({wpResult.deepScan.subdomains.length})</div>
              <div className="bg-black/40 rounded-xl p-4 space-y-1 max-h-[200px] overflow-y-auto">
                {wpResult.deepScan.subdomains.map((s:any,i:number)=>(
                  <div key={i} className="flex items-center justify-between p-2 rounded-lg hover:bg-cyan-500/5">
                    <span className="text-[11px] text-cyan-300 font-mono">{s.subdomain}</span>
                    <div className="flex items-center gap-2">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full ${s.status<400?"bg-green-500/20 text-green-300":"bg-yellow-500/20 text-yellow-300"}`}>HTTP {s.status}</span>
                      <span className="text-[10px] text-muted-foreground">{s.server}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>}
          </div>}

          {/* ══ EXPLOITATION GUIDES ══ */}
          {wpResult.exploitGuides?.length>0&&<div className="bg-gradient-to-r from-orange-900/30 to-red-900/30 border-2 border-orange-500/40 rounded-2xl p-5 space-y-4">
            <h3 className="text-lg font-bold text-orange-300 flex items-center gap-2"><Fingerprint className="w-5 h-5"/>أدلة الاستغلال العملية — كيف يخترق الهاكرز باستخدام كل سر ({wpResult.exploitGuides.length})</h3>
            <div className="text-[11px] text-orange-200/70 bg-orange-500/5 border border-orange-500/20 rounded-xl p-3 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0"/>هذا القسم يشرح الخطوات العملية التي يستخدمها المخترقون لاستغلال كل سر مكتشف — لأغراض التعلم والحماية فقط
            </div>
            <div className="space-y-3 max-h-[600px] overflow-y-auto">
              {wpResult.exploitGuides.map((guide:any,idx:number)=>(
                <div key={idx} className="bg-black/40 border border-orange-500/20 rounded-xl overflow-hidden">
                  <div className="p-4 cursor-pointer hover:bg-orange-500/5" onClick={()=>{
                    const el=document.getElementById(`exploit-guide-${idx}`);
                    if(el)el.style.display=el.style.display==="none"?"block":"none";
                  }}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Key className="w-4 h-4 text-red-400"/>
                        <span className="text-[12px] font-bold text-orange-300">{guide.secretType}</span>
                      </div>
                      <ChevronDown className="w-4 h-4 text-muted-foreground"/>
                    </div>
                    <code className="text-[11px] text-red-200 font-mono block mt-1 select-all break-all">{guide.secretValue}</code>
                    <p className="text-[10px] text-muted-foreground mt-1">{guide.description}</p>
                  </div>
                  <div id={`exploit-guide-${idx}`} style={{display:"none"}} className="border-t border-orange-500/20 p-4 space-y-3">
                    <div>
                      <div className="text-[11px] font-bold text-red-300 mb-2">خطوات الاستغلال (كما يفعلها المخترق):</div>
                      <div className="space-y-1">
                        {guide.steps.map((step:string,si:number)=>(
                          <div key={si} className="text-[11px] text-red-200/80 flex items-start gap-2">
                            <span className="text-red-400 flex-shrink-0">▸</span>{step}
                          </div>
                        ))}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-bold text-yellow-300 mb-2">الأوامر الفعلية:</div>
                      <div className="bg-black/60 rounded-lg p-3 space-y-1">
                        {guide.commands.map((cmd:string,ci:number)=>(
                          <div key={ci} className="flex items-center gap-2 group">
                            <code className="text-[10px] text-green-300 font-mono flex-1 select-all break-all">$ {cmd}</code>
                            <Copy className="w-3 h-3 text-muted-foreground opacity-0 group-hover:opacity-100 cursor-pointer" onClick={(e:any)=>{e.stopPropagation();navigator.clipboard.writeText(cmd);toast.success("تم نسخ الأمر");}}/>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-3">
                      <div className="text-[11px] font-bold text-red-300 mb-1">التأثير:</div>
                      <div className="text-[11px] text-red-200/80">{guide.impact}</div>
                    </div>
                    <div className="bg-green-500/10 border border-green-500/20 rounded-lg p-3">
                      <div className="text-[11px] font-bold text-green-300 mb-2">خطوات الإصلاح والحماية:</div>
                      <div className="space-y-1">
                        {guide.remediation.map((fix:string,fi:number)=>(
                          <div key={fi} className="text-[11px] text-green-200/80 flex items-start gap-2">
                            <span className="text-green-400 flex-shrink-0">{fi+1}.</span>{fix}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>}
        </>}

        {/* ══ WALLET PENTEST — Address Input & Start ══ */}
        {cpMode==="wallet"&&!walResult&&!walLoading&&<div className="flex-1 flex flex-col items-center justify-center gap-5 py-6">
          <div className="text-center space-y-2">
            <div className="w-20 h-20 mx-auto rounded-2xl bg-gradient-to-br from-amber-500/20 to-orange-600/20 border border-amber-500/30 flex items-center justify-center">
              <Wallet className="w-10 h-10 text-amber-400"/>
            </div>
            <h2 className="text-2xl font-bold bg-gradient-to-r from-amber-300 to-orange-400 bg-clip-text text-transparent">اختبار اختراق محفظة إلكترونية — Cipher-7</h2>
            <p className="text-sm text-muted-foreground max-w-lg mx-auto">أدخل عنوان المحفظة واختر السلسلة واضغط "ابدأ العمل" — سيتم تنفيذ 12 مرحلة تلقائياً: تعريف المحفظة، سجل المعاملات، الرموز، NFTs، العقود الذكية، التصريحات، DeFi، الأنشطة المشبوهة، الغاز، تقييم المخاطر، تقرير استخباراتي، وترسانة الأدوات</p>
          </div>
          <div className="w-full max-w-xl space-y-3">
            <div className="relative">
              <Wallet className="absolute right-4 top-1/2 -translate-y-1/2 w-5 h-5 text-amber-400"/>
              <input value={walAddr} onChange={e=>setWalAddr(e.target.value)} placeholder="أدخل عنوان المحفظة — مثال: 0x..." className="w-full bg-muted/30 border-2 border-amber-500/30 rounded-2xl px-12 py-4 text-base text-right placeholder:text-muted-foreground/50 focus:outline-none focus:border-amber-500/60 transition-all font-mono" onKeyDown={e=>{if(e.key==="Enter"&&walAddr.trim())doWalletPentest();}}/>
              <Key className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground"/>
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
              {([
                ["ETH","Ethereum"],["BSC","BNB Chain"],["POLYGON","Polygon"],["ARBITRUM","Arbitrum"],
                ["OPTIMISM","Optimism"],["BASE","Base"],["AVALANCHE","Avalanche"],["FANTOM","Fantom"],
                ["GNOSIS","Gnosis"],["LINEA","Linea"],["SCROLL","Scroll"],["ZKSYNC","zkSync"],
                ["BLAST","Blast"],["CRONOS","Cronos"],["CELO","Celo"],["MANTLE","Mantle"],
                ["MOONBEAM","Moonbeam"],["TRON","TRON (USDT)"],["BTC","Bitcoin"],
              ] as const).map(([c,label])=>(
                <button key={c} onClick={()=>setWalChain(c)} className={`py-2 rounded-lg text-xs font-bold transition-all border-2 ${walChain===c?"bg-gradient-to-r from-amber-600/30 to-orange-600/30 border-amber-500/60 text-amber-300 shadow-lg shadow-amber-900/20":"bg-muted/20 border-border/30 text-muted-foreground hover:border-amber-500/30"}`}>
                  {label}
                </button>
              ))}
            </div>
            <Button onClick={doWalletPentest} disabled={!walAddr.trim()||walLoading} size="lg" className="gap-3 bg-gradient-to-r from-amber-600 via-orange-600 to-red-600 hover:from-amber-500 hover:via-orange-500 hover:to-red-500 text-lg px-10 py-7 rounded-2xl shadow-xl shadow-amber-900/40 font-bold w-full">
              {walLoading?<Loader2 className="w-6 h-6 animate-spin"/>:<Zap className="w-6 h-6"/>}
              {walLoading?"جاري اختبار المحفظة...":"ابدأ العمل — اختبار اختراق المحفظة"}
            </Button>
          </div>
          <div className="grid grid-cols-6 gap-1 w-full max-w-xl">
            {["تعريف","معاملات","رموز","NFTs","عقود ذكية","تصريحات"].map((s,i)=><div key={i} className="text-center">
              <div className="w-6 h-6 mx-auto rounded-full bg-muted/20 border border-amber-500/30 flex items-center justify-center text-[9px] font-bold text-muted-foreground">{i+1}</div>
              <div className="text-[7px] text-muted-foreground mt-0.5">{s}</div>
            </div>)}
          </div>
          <div className="grid grid-cols-6 gap-1 w-full max-w-xl">
            {["DeFi","مشبوه","غاز","مخاطر","استخبارات","أدوات"].map((s,i)=><div key={i} className="text-center">
              <div className="w-6 h-6 mx-auto rounded-full bg-gradient-to-br from-amber-500/20 to-orange-500/20 border border-amber-500/30 flex items-center justify-center text-[9px] font-bold text-amber-400">{i+7}</div>
              <div className="text-[7px] text-amber-400/70 mt-0.5">{s}</div>
            </div>)}
          </div>
        </div>}

        {/* ══ WALLET PENTEST — Live Execution Progress ══ */}
        {cpMode==="wallet"&&walLoading&&<div className="space-y-4">
          <div className="bg-gradient-to-r from-amber-900/40 to-orange-900/40 border border-amber-500/30 rounded-2xl p-5">
            <div className="flex items-center gap-3">
              <Loader2 className="w-6 h-6 animate-spin text-amber-400"/>
              <div>
                <h2 className="text-lg font-bold text-amber-300">جاري تنفيذ اختبار اختراق المحفظة...</h2>
                <p className="text-xs text-muted-foreground">المحفظة: <span className="text-amber-300 font-mono">{walAddr.slice(0,10)}...{walAddr.slice(-6)}</span> · {walChain}</p>
              </div>
            </div>
            <div className="mt-4 h-2 bg-muted/20 rounded-full overflow-hidden">
              <div className="h-full bg-gradient-to-r from-amber-500 via-orange-500 to-red-500 rounded-full transition-all duration-1000" style={{width:`${(walActiveStep/12)*100}%`}}/>
            </div>
            <div className="text-[11px] text-muted-foreground mt-2 text-left">{walActiveStep}/12 مرحلة Cipher-7 Wallet</div>
          </div>
          {[
            {id:1,title:"تعريف المحفظة (Wallet Identification)",icon:"🔍"},
            {id:2,title:"تحليل سجل المعاملات (Transaction History)",icon:"📊"},
            {id:3,title:"فحص الرموز المميزة (Token Holdings)",icon:"🪙"},
            {id:4,title:"تحليل NFTs",icon:"🖼️"},
            {id:5,title:"تفاعلات العقود الذكية (Smart Contracts)",icon:"📜"},
            {id:6,title:"فحص التصريحات (Token Approvals)",icon:"🔓"},
            {id:7,title:"تعرض DeFi (DeFi Exposure)",icon:"🏦"},
            {id:8,title:"كشف الأنشطة المشبوهة (Suspicious Activity)",icon:"⚠️"},
            {id:9,title:"تحليل الغاز (Gas Analysis)",icon:"⛽"},
            {id:10,title:"تقييم المخاطر الشامل (Risk Assessment)",icon:"🎯"},
            {id:11,title:"تقرير الاستخبارات (Intelligence Report)",icon:"📋"},
            {id:12,title:"ترسانة الأدوات (Toolkit)",icon:"🛠️"},
          ].map(step=>{
            const revealed=walStepsRevealed.includes(step.id);
            const active=walActiveStep===step.id;
            return <div key={step.id} className={`flex items-center gap-3 px-4 py-2 rounded-xl transition-all duration-500 ${revealed?"bg-amber-500/10 border border-amber-500/20":active?"bg-amber-500/5 border border-amber-500/10 animate-pulse":"bg-muted/5 border border-transparent opacity-40"}`}>
              <span className="text-lg">{step.icon}</span>
              <span className={`text-sm font-medium ${revealed?"text-amber-300":active?"text-amber-400/70":"text-muted-foreground"}`}>{step.title}</span>
              {revealed&&<CheckCircle2 className="w-4 h-4 text-green-400 ml-auto"/>}
              {active&&!revealed&&<Loader2 className="w-4 h-4 text-amber-400 animate-spin ml-auto"/>}
            </div>;
          })}
        </div>}

        {/* ══ WALLET PENTEST — Results ══ */}
        {cpMode==="wallet"&&walResult&&<>
          <div className="space-y-4 w-full">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-xl font-bold bg-gradient-to-r from-amber-300 to-orange-400 bg-clip-text text-transparent flex items-center gap-2"><Wallet className="w-5 h-5 text-amber-400"/>نتائج اختبار اختراق المحفظة</h2>
                <p className="text-xs text-muted-foreground mt-1">المحفظة: <span className="text-amber-300 font-mono">{walResult.walletAddress}</span> · {walResult.summary?.chain} · {new Date(walResult.generatedAt).toLocaleString("ar-EG")}</p>
              </div>
              <div className="flex gap-2">
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(walResult,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`wallet-pentest-${Date.now()}.json`;a.click();URL.revokeObjectURL(url);}} variant="outline" className="gap-2 border-amber-500/30 text-amber-300"><Download className="w-4 h-4"/>تصدير JSON</Button>
                <Button onClick={()=>setWalShowReport(v=>!v)} variant="outline" className="gap-2 border-amber-500/30 text-amber-300"><BookOpen className="w-4 h-4"/>{walShowReport?"إخفاء التقرير":"التقرير الكامل"}</Button>
              </div>
            </div>

            {/* Summary Cards */}
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <div className={`p-4 rounded-xl border text-center ${walResult.summary.riskScore>60?"bg-red-500/10 border-red-500/40 shadow-lg shadow-red-900/20":"bg-amber-500/10 border-amber-500/30"}`}>
                <div className={`text-4xl font-black ${walResult.summary.riskScore>60?"text-red-400":walResult.summary.riskScore>30?"text-yellow-400":"text-emerald-400"}`}>{walResult.summary.riskScore}</div>
                <div className="text-[11px] text-muted-foreground">درجة الخطورة /100</div>
                <div className={`text-[11px] mt-1 font-semibold ${walResult.summary.riskScore>60?"text-red-400":"text-emerald-400"}`}>{walResult.summary.riskLevel}</div>
              </div>
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-center">
                <div className="text-2xl font-bold text-amber-300">{walResult.summary.balance}</div>
                <div className="text-[10px] text-muted-foreground">{walResult.summary.chain}</div>
                <div className="text-[10px] text-emerald-400">${walResult.summary.balanceUSD}</div>
              </div>
              <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-center">
                <div className="text-3xl font-bold text-red-400">{walResult.summary.criticalCount}</div>
                <div className="text-[10px] text-muted-foreground">حرج</div>
              </div>
              <div className="p-3 rounded-xl bg-orange-500/10 border border-orange-500/20 text-center">
                <div className="text-3xl font-bold text-orange-400">{walResult.summary.highCount}</div>
                <div className="text-[10px] text-muted-foreground">عالي</div>
              </div>
              <div className="p-3 rounded-xl bg-violet-500/10 border border-violet-500/20 text-center">
                <div className="text-3xl font-bold text-violet-400">{walResult.summary.approvalCount}</div>
                <div className="text-[10px] text-muted-foreground">تصريحات نشطة</div>
              </div>
            </div>

            {/* Extra info row */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-center">
                <div className="text-2xl font-bold text-blue-300">{walResult.summary.txCount}</div>
                <div className="text-[10px] text-muted-foreground">معاملات</div>
              </div>
              <div className="p-3 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-center">
                <div className="text-2xl font-bold text-cyan-300">{walResult.summary.tokenCount}</div>
                <div className="text-[10px] text-muted-foreground">رموز مميزة</div>
              </div>
              <div className="p-3 rounded-xl bg-pink-500/10 border border-pink-500/20 text-center">
                <div className="text-2xl font-bold text-pink-300">{walResult.summary.nftCount}</div>
                <div className="text-[10px] text-muted-foreground">NFTs</div>
              </div>
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-center">
                <div className="text-2xl font-bold text-emerald-300">{walResult.summary.defiProtocols?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">بروتوكولات DeFi</div>
              </div>
            </div>

            {/* DeFi Protocols */}
            {walResult.summary?.defiProtocols?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-amber-500/20 rounded-xl px-4 py-3">
              <span className="text-[11px] font-semibold text-amber-300">DeFi:</span>
              {walResult.summary.defiProtocols.map((p:string,i:number)=><span key={i} className="text-[11px] px-3 py-1 rounded-full font-medium bg-amber-500/10 border border-amber-500/30 text-amber-300">{p}</span>)}
            </div>}

            {/* Suspicious Risks */}
            {walResult.summary?.suspiciousRisks?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-red-500/20 rounded-xl px-4 py-3">
              <span className="text-[11px] font-semibold text-red-300">مخاطر:</span>
              {walResult.summary.suspiciousRisks.map((r:string,i:number)=><span key={i} className="text-[11px] px-3 py-1 rounded-full font-medium bg-red-500/10 border border-red-500/30 text-red-300">{r}</span>)}
            </div>}

            {/* AI Report */}
            {walShowReport&&walResult.report&&<div className="bg-black/30 border border-amber-500/20 rounded-2xl p-5 max-h-[500px] overflow-y-auto">
              <h3 className="text-sm font-bold text-amber-300 mb-3">تقرير الاستخبارات الأمنية — AI</h3>
              <div className="whitespace-pre-wrap text-[12px] text-muted-foreground leading-relaxed font-mono">{walResult.report}</div>
            </div>}

            {/* Steps Accordion */}
            {walResult.steps.map((step:any)=>{
              const isOpen=walExpanded.has(step.id);
              const statusIcons:Record<string,string>={"success":"✅","critical":"🔴","warning":"⚠️"};
              const statusLabels:Record<string,string>={"success":"مكتمل","critical":"حرج","warning":"تحذير"};
              return <div key={step.id} className="border border-border/30 rounded-xl overflow-hidden bg-card/30">
                <button onClick={()=>{const n=new Set(walExpanded);if(n.has(step.id))n.delete(step.id);else n.add(step.id);setWalExpanded(n);}} className="w-full flex items-center gap-3 p-4 hover:bg-white/5 transition-all text-right">
                  <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-amber-500/20 to-orange-500/20 border border-amber-500/30 flex items-center justify-center text-xs font-bold text-amber-300 shrink-0">{step.id}</div>
                  <div className="flex-1 text-right">
                    <div className="font-semibold text-sm">{step.title}</div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">{step.details}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] px-2 py-1 rounded-full border bg-muted/20 font-medium">{statusIcons[step.status]||"✅"} {statusLabels[step.status]||"مكتمل"}</span>
                    <span className="text-[10px] text-muted-foreground bg-muted/10 px-2 py-0.5 rounded-full">{step.findings?.length||0} نتائج</span>
                    {isOpen?<ChevronDown className="w-4 h-4 text-muted-foreground"/>:<ChevronRight className="w-4 h-4 text-muted-foreground"/>}
                  </div>
                </button>
                {isOpen&&<div className="border-t border-border/30 p-4 space-y-3 bg-black/20">
                  {step.findings?.length>0&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-amber-300 flex items-center gap-1"><Search className="w-3 h-3"/>الاكتشافات ({step.findings.length})</div>
                    <div className="bg-black/30 rounded-lg p-3 max-h-[400px] overflow-y-auto space-y-0.5">
                      {step.findings.map((f:string,fi:number)=><div key={fi} className={`text-[11px] font-mono ${f.includes("CRITICAL")?"text-red-300":f.includes("HIGH")?"text-orange-300":f.includes("MEDIUM")?"text-yellow-300":f.includes("═══")||f.includes("╔")?"text-amber-300 font-bold":"text-muted-foreground"}`}>{f}</div>)}
                    </div>
                  </div>}
                  {step.commands?.length>0&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-amber-300 flex items-center gap-1"><Terminal className="w-3 h-3"/>أوامر ({step.commands.length})</div>
                    <div className="bg-black/40 rounded-lg p-3 space-y-1">
                      {step.commands.map((cmd:string,ci:number)=><div key={ci} className="flex items-center gap-2 text-[11px] font-mono text-amber-200/80 hover:text-amber-100 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(cmd);toast.success("تم النسخ");}}><span className="text-amber-500">$</span>{cmd}</div>)}
                    </div>
                  </div>}
                  {step.pythonScript&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-amber-300 flex items-center gap-1"><Code className="w-3 h-3"/>Python Script</div>
                    <div className="bg-black/40 rounded-lg p-3 max-h-48 overflow-y-auto">
                      <pre className="text-[10px] text-green-300/80 font-mono whitespace-pre-wrap">{step.pythonScript}</pre>
                    </div>
                    <Button onClick={()=>{const b=new Blob([step.pythonScript],{type:"text/plain"});const u=URL.createObjectURL(b);const a=document.createElement("a");a.href=u;a.download=`cipher7_wallet_pentest.py`;a.click();URL.revokeObjectURL(u);}} variant="outline" size="sm" className="gap-1 text-[10px] border-amber-500/30 text-amber-300"><Download className="w-3 h-3"/>تحميل السكريبت</Button>
                  </div>}
                </div>}
              </div>;
            })}

            {/* Cipher-7 Summary */}
            {walResult.cipher7&&<div className="bg-gradient-to-r from-amber-900/30 to-orange-900/30 border border-amber-500/30 rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-amber-300 flex items-center gap-2"><Shield className="w-4 h-4"/>ملخص Cipher-7 Wallet Engine</h3>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-center">
                  <div className="text-2xl font-bold text-amber-300">{walResult.cipher7.totalFindings}</div>
                  <div className="text-[10px] text-muted-foreground">إجمالي الاكتشافات</div>
                </div>
                <div className="p-3 rounded-xl bg-orange-500/10 border border-orange-500/20 text-center">
                  <div className="text-2xl font-bold text-orange-300">{walResult.cipher7.phasesExecuted}</div>
                  <div className="text-[10px] text-muted-foreground">مراحل منفذة</div>
                </div>
                <div className="p-3 rounded-xl bg-pink-500/10 border border-pink-500/20 text-center">
                  <div className="text-lg font-bold text-pink-300">v{walResult.cipher7.engineVersion}</div>
                  <div className="text-[10px] text-muted-foreground">إصدار المحرك</div>
                </div>
              </div>
            </div>}
          </div>
        </>}

        {/* ── Sequential Pipeline: Live Progress ── */}
        {cpMode==="apk"&&seqRunning&&<div className="space-y-4 w-full">
          <div className="bg-gradient-to-r from-violet-900/40 via-cyan-900/40 to-emerald-900/40 border border-violet-500/30 rounded-2xl p-5">
            <div className="flex items-center gap-3">
              <Loader2 className="w-6 h-6 animate-spin text-violet-400"/>
              <div>
                <h2 className="text-lg font-bold text-violet-300">جاري تنفيذ الخط المتسلسل الكامل...</h2>
                <p className="text-xs text-muted-foreground">الملف: {cpFile?.name} ({cpFile?((cpFile.size/1024/1024).toFixed(1)+" MB"):""})</p>
              </div>
            </div>
            <div className="mt-4 flex gap-2">
              {[{n:1,label:"Firebase Audit",color:"from-orange-500 to-red-500"},{n:2,label:"Cloud Pentest",color:"from-cyan-500 to-blue-500"},{n:3,label:"Full Auto Clone",color:"from-emerald-500 to-teal-500"}].map(p=>(
                <div key={p.n} className="flex-1">
                  <div className={`h-2 rounded-full overflow-hidden ${seqPhase>p.n?"bg-green-500":seqPhase===p.n?`bg-gradient-to-r ${p.color} animate-pulse`:"bg-muted/20"}`}>
                    {seqPhase===p.n&&<div className="h-full bg-white/20 animate-pulse rounded-full" style={{width:"60%"}}/>}
                  </div>
                  <div className={`text-[10px] mt-1 text-center ${seqPhase===p.n?"text-violet-300 font-bold":seqPhase>p.n?"text-green-400":"text-muted-foreground"}`}>{seqPhase>p.n?"✓ ":seqPhase===p.n?"▶ ":""}{p.label}</div>
                </div>
              ))}
            </div>
          </div>
          <div className="bg-black/40 border border-border/30 rounded-xl p-3 max-h-60 overflow-y-auto font-mono text-[11px] text-green-400/80 space-y-0.5">
            {seqLogs.slice(-40).map((log,i)=><div key={i} className={log.includes("[ERROR]")?"text-red-400":log.includes("[PHASE")?"text-cyan-300":log.includes("[SECRET]")?"text-yellow-400":log.includes("[PIPELINE]")?"text-violet-300 font-bold":""}>{log}</div>)}
          </div>
        </div>}

        {/* ── Sequential Pipeline: Done ── */}
        {cpMode==="apk"&&seqDone&&!seqRunning&&<div className="bg-gradient-to-r from-green-900/30 to-emerald-900/30 border border-green-500/40 rounded-2xl p-5 w-full text-center space-y-2">
          <div className="text-2xl font-bold text-green-400">اكتمل الخط المتسلسل بالكامل</div>
          <div className="text-sm text-muted-foreground">Firebase Audit + Cloud Pentest + Full Auto Clone — تم تنفيذ جميع المراحل بنجاح</div>
          <div className="flex gap-2 justify-center text-xs">
            {dfbResult&&<span className="px-3 py-1 rounded-full bg-orange-500/20 text-orange-300 border border-orange-500/30">Firebase: {dfbResult?.summary?.totalConfigs||0} إعدادات</span>}
            {cpResult&&<span className="px-3 py-1 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">Pentest: {cpResult?.summary?.riskScore||0}/100</span>}
            {facResult&&<span className="px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">Clone: {facResult?.success?"ناجح":"فشل"}</span>}
          </div>
        </div>}

{/* الزر الجديد: Live Audit */}
{cpMode==="apk"&&<Button
  onClick={async () => {
    const projectIdInput = prompt("أدخل Firebase Project ID (أو استخدم المُستخرج من التقرير):");
    if (!projectIdInput) return;
    
    toast.info("جاري التدقيق الحي...");
    try {
      const response = await fetch('/api/reverse/cloud-pentest/live-audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: projectIdInput })
      });
      const data = await response.json();
      
      if (data.success) {
        // إظهار النتائج للمستخدم (سنعرضها في console أو alert حالياً)
        console.log("Live Audit Results:", data);
        alert("✅ تم العثور على بيانات! شاهد الـ console أو استخدم البيانات المعروضة.");
        toast.success("تم العثور على بيانات!");
      } else {
        toast.error(`فشل: ${data.error}`);
      }
    } catch (e) {
      toast.error("فشل الاتصال بالجندي المحلي.");
    }
  }}
  className="gap-3 bg-gradient-to-r from-red-600 to-orange-600 hover:from-red-500 hover:to-orange-500 text-base px-8 py-6 rounded-xl shadow-lg shadow-red-900/30"
  style={{ marginTop: '10px' }}
>
  <Zap className="w-5 h-5"/> Live Audit (فحص السحابة مباشرة)
</Button>}
        {/* ── PHASE 2: Live Execution (Steps Revealing) ── */}
        {cpMode==="apk"&&cpLoading&&<div className="space-y-4">
          <div className="bg-gradient-to-r from-cyan-900/40 to-blue-900/40 border border-cyan-500/30 rounded-2xl p-5">
            <div className="flex items-center gap-3">
              <Loader2 className="w-6 h-6 animate-spin text-cyan-400"/>
              <div>
                <h2 className="text-lg font-bold text-cyan-300">جاري الفحص الموحد — 45 مرحلة (9 مجموعات A-I)...</h2>
                <p className="text-xs text-muted-foreground">الملف: {cpFile?.name} ({cpFile?((cpFile.size/1024/1024).toFixed(1)+" MB"):""})</p>
              </div>
            </div>
            <div className="mt-4 h-2 bg-muted/20 rounded-full overflow-hidden">
              <div className="h-full bg-gradient-to-r from-cyan-500 via-violet-500 to-orange-500 via-emerald-500 rounded-full transition-all duration-1000" style={{width:`${(cpActiveStep/45)*100}%`}}/>
            </div>
            <div className="text-[11px] text-muted-foreground mt-2 text-left">{cpActiveStep}/45 مرحلة — {cpActiveStep<=3?"A: التفكيك":cpActiveStep<=8?"B: الاستخراج العميق":cpActiveStep<=14?"C: اختبار المفاتيح":cpActiveStep<=21?"D: اختراق السحابة":cpActiveStep<=30?"E: فحص الويب":cpActiveStep<=33?"F: Headless Browser":cpActiveStep<=38?"G: تعديل APK":cpActiveStep<=42?"H: البناء والتوقيع":"I: التقرير النهائي"}</div>
          </div>
          {/* ═══ 9 Phase Groups (A-I) ═══ */}
          {[
            {group:"A",title:"التفكيك والاستطلاع",color:"cyan",steps:[
              {id:1,title:"تفكيك APK ذكي حسب الذاكرة",desc:"APKTool + Memory-Aware decompilation",icon:"📦"},
              {id:2,title:"تحليل AndroidManifest",desc:"الحزمة + الأذونات + المكونات + SDK",icon:"📋"},
              {id:3,title:"حذف التوقيعات القديمة",desc:"META-INF Purge — تنظيف التوقيعات السابقة",icon:"🧹"},
            ]},
            {group:"B",title:"الاستخراج العميق",color:"blue",steps:[
              {id:4,title:"استخراج الأسرار والتوكنات (25+ نمط)",desc:"Firebase + AWS + JWT + Stripe + GitHub + Bearer + DB URIs",icon:"🔑"},
              {id:5,title:"اكتشاف Firebase العميق (12 طبقة)",desc:"google-services.json + smali + XML + strings + assets",icon:"🔥"},
              {id:6,title:"استخراج نقاط النهاية (URLs/APIs)",desc:"جميع الروابط من smali/XML/JSON",icon:"🌐"},
              {id:7,title:"تحليل google-services.json",desc:"Project ID + API Key + App ID + Storage Bucket",icon:"📄"},
              {id:8,title:"استخراج معلومات التشفير والشهادات",desc:"Private Keys + Certificates + Keystores",icon:"🔐"},
            ]},
            {group:"C",title:"اختبار المفاتيح (حقيقي/وهمي)",color:"yellow",steps:[
              {id:9,title:"اختبار مفاتيح Firebase API",desc:"identitytoolkit API — حقيقي أو وهمي",icon:"🔥"},
              {id:10,title:"اختبار مفاتيح AWS",desc:"AKIA format validation + Secret Key check",icon:"☁️"},
              {id:11,title:"اختبار Stripe/GitHub/Slack",desc:"API balance + user endpoint + webhook test",icon:"💳"},
              {id:12,title:"اختبار JWT Tokens",desc:"decode header/payload + expiry + issuer",icon:"🎫"},
              {id:13,title:"اختبار Database URIs",desc:"MongoDB + PostgreSQL + Redis + MySQL",icon:"🗄️"},
              {id:14,title:"اختبار Bearer Tokens والمفاتيح العامة",desc:"طول + صيغة + اختبار يدوي",icon:"🔓"},
            ]},
            {group:"D",title:"اختراق السحابة",color:"red",steps:[
              {id:15,title:"اختراق Firebase RTDB (قراءة)",desc:"/.json?shallow=true — root keys مكشوفة",icon:"📡"},
              {id:16,title:"اختراق Firebase RTDB (كتابة)",desc:"PUT test — كتابة غير مصرّح بها",icon:"✏️"},
              {id:17,title:"اختراق Firestore (قراءة/كتابة)",desc:"REST API — documents + collections",icon:"📊"},
              {id:18,title:"اختراق Firebase Storage",desc:"قائمة ملفات + رفع غير مصرّح",icon:"📁"},
              {id:19,title:"اختراق Firebase Auth",desc:"إنشاء حسابات مجهولة — Anonymous signup",icon:"👤"},
              {id:20,title:"تحميل بيانات السحابة المكشوفة",desc:"RTDB dump + Firestore export",icon:"💾"},
              {id:21,title:"تغيير الخطة إلى Pro + فتح النقاط",desc:"كتابة /users /subscriptions /premium /coins",icon:"💎"},
            ]},
            {group:"E",title:"فحص الويب على Backends (25 خطوة)",color:"violet",steps:[
              {id:22,title:"استطلاع الخادم (Headers + Technologies)",desc:"HTTP fetch + headers + redirects",icon:"🔍"},
              {id:23,title:"استخراج أسرار الويب",desc:"API keys + tokens في HTML/JS",icon:"🔐"},
              {id:24,title:"IDOR + مسارات حساسة",desc:"/.env + /.git + user enumeration",icon:"📂"},
              {id:25,title:"قواعد بيانات مكشوفة + Webhooks",desc:"MongoDB + Redis + Elasticsearch + callbacks",icon:"🗄️"},
              {id:26,title:"SQLi + XSS Testing",desc:"SQL injection + Cross-Site Scripting",icon:"💉"},
              {id:27,title:"SSRF + LFI + SSTI",desc:"Server-Side attacks + Local File Inclusion",icon:"🎯"},
              {id:28,title:"Backend Fuzzing (Forced Browsing)",desc:"Bruteforce مسارات + LFI payloads + SSRF",icon:"🔨"},
              {id:29,title:"Crawler + DOM XSS + WAF",desc:"Deep crawling + WAF detection",icon:"🕷️"},
              {id:30,title:"ترويسات أمنية + مصادقة",desc:"CSP + CORS + Auth + rate limiting",icon:"🛡️"},
            ]},
            {group:"F",title:"Headless Browser (Puppeteer)",color:"orange",steps:[
              {id:31,title:"إطلاق Puppeteer + Network Interception",desc:"Chromium headless على backend المستخرج",icon:"🌐"},
              {id:32,title:"JS Runtime Analysis + API Discovery",desc:"eval() + fetch + XHR + WebSocket + dynamic scripts",icon:"🔍"},
              {id:33,title:"تحليل الأداء والأمان",desc:"Mixed Content + Source Maps + Performance Metrics",icon:"⚡"},
            ]},
            {group:"G",title:"تعديل APK (Smali Patching)",color:"emerald",steps:[
              {id:34,title:"إزالة الإعلانات (AdMob/Facebook/Unity)",desc:"حذف مكونات الإعلانات من Manifest + smali",icon:"🚫"},
              {id:35,title:"فتح Premium + فتح النقاط",desc:"isPremium → true + coins/points unlock",icon:"💰"},
              {id:36,title:"إزالة License Check (LVL/Play)",desc:"License Verification Library bypass",icon:"🔓"},
              {id:37,title:"تجاوز تسجيل الدخول (Login Bypass)",desc:"إعادة توجيه Activity الرئيسية",icon:"🚪"},
              {id:38,title:"تحييد حماية التطبيق",desc:"Root + Tamper + SSL Pin + Emulator detection",icon:"🛡️"},
            ]},
            {group:"H",title:"البناء والتوقيع",color:"pink",steps:[
              {id:39,title:"إعادة بناء APK (APKTool)",desc:"--use-aapt2 + fallback build",icon:"🔧"},
              {id:40,title:"محاذاة ZIP (zipalign — 4-byte)",desc:"zipalign -f 4 — تحسين أداء التحميل",icon:"📐"},
              {id:41,title:"التوقيع الرقمي (V1+V2+V3)",desc:"apksigner — متوافق مع Android 7-14+",icon:"✍️"},
              {id:42,title:"بوابة الجودة (التحقق)",desc:"Signature verify + ZIP integrity + Manifest check",icon:"🏁"},
            ]},
            {group:"I",title:"التقرير النهائي",color:"amber",steps:[
              {id:43,title:"تقرير اختبار المفاتيح (حقيقي/وهمي)",desc:"ملخص كل مفتاح: valid/invalid/expired/partial",icon:"📝"},
              {id:44,title:"تقرير استغلال السحابة",desc:"RTDB + Firestore + Storage + Auth + بيانات محمّلة",icon:"☁️"},
              {id:45,title:"التقرير الموحد النهائي",desc:"حجم APK + أسرار + ثغرات + توقيع + ZIP",icon:"📊"},
            ]},
          ].map(g=>{
            const colors:Record<string,{border:string,bg:string,text:string,activeBg:string,activeText:string,activeBorder:string}>={
              cyan:{border:"border-cyan-500/20",bg:"bg-cyan-950/10",text:"text-cyan-400",activeBg:"bg-cyan-500/5",activeText:"text-cyan-300",activeBorder:"border-cyan-500/60"},
              blue:{border:"border-blue-500/20",bg:"bg-blue-950/10",text:"text-blue-400",activeBg:"bg-blue-500/5",activeText:"text-blue-300",activeBorder:"border-blue-500/60"},
              yellow:{border:"border-yellow-500/20",bg:"bg-yellow-950/10",text:"text-yellow-400",activeBg:"bg-yellow-500/5",activeText:"text-yellow-300",activeBorder:"border-yellow-500/60"},
              red:{border:"border-red-500/20",bg:"bg-red-950/10",text:"text-red-400",activeBg:"bg-red-500/5",activeText:"text-red-300",activeBorder:"border-red-500/60"},
              violet:{border:"border-violet-500/20",bg:"bg-violet-950/10",text:"text-violet-400",activeBg:"bg-violet-500/5",activeText:"text-violet-300",activeBorder:"border-violet-500/60"},
              orange:{border:"border-orange-500/20",bg:"bg-orange-950/10",text:"text-orange-400",activeBg:"bg-orange-500/5",activeText:"text-orange-300",activeBorder:"border-orange-500/60"},
              emerald:{border:"border-emerald-500/20",bg:"bg-emerald-950/10",text:"text-emerald-400",activeBg:"bg-emerald-500/5",activeText:"text-emerald-300",activeBorder:"border-emerald-500/60"},
              pink:{border:"border-pink-500/20",bg:"bg-pink-950/10",text:"text-pink-400",activeBg:"bg-pink-500/5",activeText:"text-pink-300",activeBorder:"border-pink-500/60"},
              amber:{border:"border-amber-500/20",bg:"bg-amber-950/10",text:"text-amber-400",activeBg:"bg-amber-500/5",activeText:"text-amber-300",activeBorder:"border-amber-500/60"},
            };
            const c=colors[g.color]||colors.cyan;
            return(<div key={g.group} className={`${c.border} rounded-xl p-3 ${c.bg}`}>
              <h3 className={`text-xs font-bold ${c.text} mb-2`}>المرحلة {g.group} — {g.title} ({g.steps.length} خطوات)</h3>
              {g.steps.map(step=>{
                const revealed=cpStepsRevealed.includes(step.id);
                const active=cpActiveStep===step.id;
                return(<div key={step.id} className={`rounded-xl border overflow-hidden transition-all duration-700 ${!revealed?"opacity-20 border-border/20":"opacity-100"} ${active?`${c.activeBorder} ${c.activeBg} shadow-lg`:"border-border/40 bg-card/30"}`}>
                  <div className="flex items-center gap-3 p-3">
                    <span className={`w-9 h-9 rounded-full flex items-center justify-center text-base shrink-0 ${active?"animate-pulse bg-muted/30":"bg-muted/20"}`}>{active?<Loader2 className={`w-4 h-4 animate-spin ${c.activeText}`}/>:revealed?"✅":step.icon}</span>
                    <div className="flex-1 text-right">
                      <div className={`font-semibold text-sm ${active?c.activeText:"text-foreground/80"}`}>{step.id}. {step.title}</div>
                      <div className="text-[11px] text-muted-foreground">{step.desc}</div>
                    </div>
                    <span className={`text-[10px] px-2 py-0.5 rounded-full ${active?`bg-muted/20 ${c.activeText} border ${c.activeBorder}`:"bg-muted/10 text-muted-foreground border border-transparent"}`}>{active?"جاري...":revealed?"مكتمل":"انتظار"}</span>
                  </div>
                </div>);
              })}
            </div>);
          })}
        </div>}

        {/* ── Full Auto Clone: Live Progress ── */}
        {facLoading&&<div className="space-y-4">
          <div className="bg-gradient-to-r from-emerald-900/40 to-teal-900/40 border border-emerald-500/30 rounded-2xl p-5">
            <div className="flex items-center gap-3">
              <Loader2 className="w-6 h-6 animate-spin text-emerald-400"/>
              <div>
                <h2 className="text-lg font-bold text-emerald-300">جاري تنفيذ Full Auto Clone...</h2>
                <p className="text-xs text-muted-foreground">المرحلة {facActivePhase}/6 — {cpFile?.name}</p>
              </div>
            </div>
            <div className="mt-4 h-2 bg-muted/20 rounded-full overflow-hidden">
              <div className="h-full bg-gradient-to-r from-emerald-500 to-teal-500 rounded-full transition-all duration-1000" style={{width:`${(facActivePhase/6)*100}%`}}/>
            </div>
            <div className="grid grid-cols-6 gap-1 mt-3">
              {["تحليل سحابي","تفكيك","تعديل Smali","بناء+توقيع","تحقق","تحميل"].map((s,i)=><div key={i} className={`text-center text-[9px] py-1 rounded ${facActivePhase>i+1?"text-emerald-300 bg-emerald-500/10":facActivePhase===i+1?"text-emerald-200 bg-emerald-500/20 animate-pulse":"text-muted-foreground"}`}>{s}</div>)}
            </div>
          </div>
          <div className="bg-black/40 border border-emerald-500/20 rounded-xl p-3 max-h-60 overflow-y-auto font-mono text-[11px] text-emerald-300/80 space-y-0.5">
            {facLogs.slice(-30).map((l,i)=><div key={i} className={l.includes("[ERROR]")?"text-red-400":l.includes("[SECRET]")?"text-yellow-300":l.includes("[DONE]")?"text-emerald-300 font-bold":""}>{l}</div>)}
          </div>
        </div>}

        {/* ── Full Auto Clone: Results Panel ── */}
        {facResult&&<div className="space-y-4">
          <div className={`bg-gradient-to-r ${facResult.success?"from-emerald-900/40 to-teal-900/40 border-emerald-500/30":"from-red-900/40 to-orange-900/40 border-red-500/30"} border rounded-2xl p-5`}>
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <Rocket className={`w-8 h-8 ${facResult.success?"text-emerald-400":"text-red-400"}`}/>
                <div>
                  <h2 className={`text-xl font-bold ${facResult.success?"text-emerald-300":"text-red-300"}`}>تقرير Full Auto Clone</h2>
                  <p className="text-xs text-muted-foreground mt-1">{new Date(facResult.generatedAt).toLocaleString("ar-EG")}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button onClick={()=>setFacResult(null)} variant="outline" className="gap-2 border-emerald-500/30 text-emerald-300"><Undo2 className="w-4 h-4"/>استنساخ جديد</Button>
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(facResult,null,2)],{type:"application/json"});const u=URL.createObjectURL(blob);const a=document.createElement("a");a.href=u;a.download=`full-auto-clone-report-${Date.now()}.json`;a.click();URL.revokeObjectURL(u);}} variant="outline" className="gap-2 border-emerald-500/30 text-emerald-300"><Download className="w-4 h-4"/>تصدير JSON</Button>
                {facResult.success&&facResult.downloadId&&<Button onClick={()=>{const a=document.createElement("a");a.href=`/api/reverse/stream/download/${facResult.downloadId}`;a.download=`fullclone-${cpFile?.name||"app.apk"}`;a.click();}} className="gap-2 bg-emerald-600 hover:bg-emerald-500"><Download className="w-4 h-4"/>تحميل APK</Button>}
              </div>
            </div>
          </div>

          {/* Clone Report Summary */}
          {facResult.cloneReport&&<div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="p-4 rounded-xl border bg-emerald-500/10 border-emerald-500/30 text-center">
              <div className="text-2xl font-bold text-emerald-300">{facResult.cloneReport.premiumMethodsPatched}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Premium Patched</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${facResult.cloneReport.loginBypassed?"bg-green-500/10 border-green-500/30":"bg-muted/10 border-border/30"}`}>
              <div className="text-2xl font-bold">{facResult.cloneReport.loginBypassed?"تم":"لا"}</div>
              <div className="text-[10px] text-muted-foreground mt-1">تجاوز تسجيل الدخول</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${facResult.cloneReport.adsRemoved?"bg-green-500/10 border-green-500/30":"bg-muted/10 border-border/30"}`}>
              <div className="text-2xl font-bold">{facResult.cloneReport.adsRemoved?"مُزالة":"لا"}</div>
              <div className="text-[10px] text-muted-foreground mt-1">الإعلانات</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${facResult.cloneReport.tamperNeutralized?"bg-green-500/10 border-green-500/30":"bg-muted/10 border-border/30"}`}>
              <div className="text-2xl font-bold">{facResult.cloneReport.tamperNeutralized?"محيّد":"لا"}</div>
              <div className="text-[10px] text-muted-foreground mt-1">الحماية</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${facResult.cloneReport.fridaInjected?"bg-violet-500/10 border-violet-500/30":"bg-muted/10 border-border/30"}`}>
              <div className="text-2xl font-bold">{facResult.cloneReport.fridaInjected?"محقون":"لا"}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Frida Gadget</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${facResult.cloneReport.pointsUnlocked?"bg-green-500/10 border-green-500/30":"bg-muted/10 border-border/30"}`}>
              <div className="text-2xl font-bold">{facResult.cloneReport.pointsUnlocked?"MAX":"لا"}</div>
              <div className="text-[10px] text-muted-foreground mt-1">النقاط/العملات</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${facResult.cloneReport.signatureVerified?"bg-green-500/10 border-green-500/30":"bg-yellow-500/10 border-yellow-500/30"}`}>
              <div className="text-2xl font-bold">{facResult.cloneReport.signatureVerified?"صحيح":"فشل"}</div>
              <div className="text-[10px] text-muted-foreground mt-1">التوقيع</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${facResult.cloneReport.zipIntegrity?"bg-green-500/10 border-green-500/30":"bg-red-500/10 border-red-500/30"}`}>
              <div className="text-2xl font-bold">{facResult.cloneReport.zipIntegrity?"سليم":"تالف"}</div>
              <div className="text-[10px] text-muted-foreground mt-1">سلامة ZIP</div>
            </div>
          </div>}

          {/* Audit Report (advanced technique from Clone section) */}
          {facResult.auditReport&&<div className="bg-gradient-to-r from-indigo-900/30 to-violet-900/30 border border-indigo-500/30 rounded-2xl p-4 space-y-3">
            <h3 className="text-sm font-bold text-indigo-300 flex items-center gap-2"><Scan className="w-4 h-4"/>تقرير التدقيق الشامل (Audit Report)</h3>
            <div className="grid grid-cols-3 md:grid-cols-6 gap-2">
              <div className="p-2.5 rounded-lg bg-indigo-500/10 border border-indigo-500/20 text-center">
                <div className="text-lg font-bold text-indigo-300">{facResult.auditReport.secretsFound}</div>
                <div className="text-[9px] text-muted-foreground">أسرار</div>
              </div>
              <div className="p-2.5 rounded-lg bg-indigo-500/10 border border-indigo-500/20 text-center">
                <div className="text-lg font-bold text-indigo-300">{facResult.auditReport.endpointsDiscovered}</div>
                <div className="text-[9px] text-muted-foreground">نقاط نهاية</div>
              </div>
              <div className="p-2.5 rounded-lg bg-indigo-500/10 border border-indigo-500/20 text-center">
                <div className="text-lg font-bold text-indigo-300">{facResult.auditReport.premiumMethodsPatched}</div>
                <div className="text-[9px] text-muted-foreground">Premium</div>
              </div>
              <div className={`p-2.5 rounded-lg border text-center ${facResult.auditReport.loginBypassed?"bg-green-500/10 border-green-500/20":"bg-muted/10 border-border/20"}`}>
                <div className="text-lg font-bold">{facResult.auditReport.loginBypassed?"نعم":"لا"}</div>
                <div className="text-[9px] text-muted-foreground">تجاوز الدخول</div>
              </div>
              <div className={`p-2.5 rounded-lg border text-center ${facResult.auditReport.fridaInjected?"bg-violet-500/10 border-violet-500/20":"bg-muted/10 border-border/20"}`}>
                <div className="text-lg font-bold">{facResult.auditReport.fridaInjected?"نعم":"لا"}</div>
                <div className="text-[9px] text-muted-foreground">Frida</div>
              </div>
              <div className={`p-2.5 rounded-lg border text-center ${facResult.auditReport.tamperNeutralized?"bg-green-500/10 border-green-500/20":"bg-muted/10 border-border/20"}`}>
                <div className="text-lg font-bold">{facResult.auditReport.tamperNeutralized?"نعم":"لا"}</div>
                <div className="text-[9px] text-muted-foreground">تحييد الحماية</div>
              </div>
            </div>
            <div className="text-[10px] text-indigo-300/60 font-mono">الحزمة: {facResult.auditReport.packageName} | التعديلات: {facResult.auditReport.modifications?.length||0}</div>
          </div>}

          {/* Phase Results */}
          {facResult.phases&&<div className="space-y-2">
            <h3 className="text-sm font-semibold text-emerald-300">مراحل التنفيذ</h3>
            {facResult.phases.map((p:any)=><div key={p.phase} className={`rounded-xl border p-3 ${p.status==="success"?"border-green-500/30 bg-green-500/5":p.status==="warning"?"border-yellow-500/30 bg-yellow-500/5":"border-red-500/30 bg-red-500/5"}`}>
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold">{p.phase}. {p.name}</span>
                <span className={`text-[10px] px-2 py-0.5 rounded-full ${p.status==="success"?"bg-green-500/20 text-green-300":p.status==="warning"?"bg-yellow-500/20 text-yellow-300":"bg-red-500/20 text-red-300"}`}>{p.status} ({p.duration}ms)</span>
              </div>
              {p.details.length>0&&<div className="mt-2 space-y-0.5">{p.details.map((d:string,i:number)=><div key={i} className="text-[11px] text-muted-foreground font-mono">{d}</div>)}</div>}
            </div>)}
          </div>}

          {/* Secrets (FULL PLAIN TEXT) */}
          {facResult.pentest?.secrets?.length>0&&<div className="space-y-2">
            <h3 className="text-sm font-semibold text-yellow-300">الأسرار المكتشفة — نص كامل ({facResult.pentest.secrets.length})</h3>
            <div className="bg-black/50 border border-yellow-500/20 rounded-xl p-3 max-h-72 overflow-y-auto">
              <table className="w-full text-[11px]">
                <thead><tr className="text-yellow-300/80 border-b border-yellow-500/20"><th className="text-right pb-2 pr-2">النوع</th><th className="text-right pb-2 pr-2">القيمة</th><th className="text-right pb-2">الملف</th></tr></thead>
                <tbody>{facResult.pentest.secrets.map((s:any,i:number)=><tr key={i} className="border-b border-border/10 hover:bg-yellow-500/5">
                  <td className="py-1.5 pr-2"><span className="px-1.5 py-0.5 rounded bg-yellow-500/20 text-yellow-300 text-[9px]">{s.type}</span></td>
                  <td className="py-1.5 pr-2 font-mono text-yellow-200 break-all select-all">{s.value}</td>
                  <td className="py-1.5 text-muted-foreground truncate max-w-[150px]">{s.file}:{s.line??""}</td>
                </tr>)}</tbody>
              </table>
            </div>
          </div>}

          {/* Endpoints */}
          {facResult.pentest?.endpoints?.length>0&&<div className="space-y-2">
            <h3 className="text-sm font-semibold text-cyan-300">نقاط النهاية ({facResult.pentest.endpoints.length})</h3>
            <div className="bg-black/40 border border-cyan-500/20 rounded-xl p-3 max-h-48 overflow-y-auto space-y-1">
              {facResult.pentest.endpoints.map((ep:string,i:number)=><div key={i} className="text-[11px] font-mono text-cyan-300/80 hover:text-cyan-200 cursor-pointer" onClick={()=>{navigator.clipboard.writeText(ep);toast.success("تم النسخ")}}>{ep}</div>)}
            </div>
          </div>}

          {/* Modifications */}
          {facResult.cloneReport?.modifications?.length>0&&<div className="space-y-2">
            <h3 className="text-sm font-semibold text-purple-300">التعديلات المطبقة ({facResult.cloneReport.modifications.length})</h3>
            <div className="bg-black/40 border border-purple-500/20 rounded-xl p-3 max-h-48 overflow-y-auto space-y-1">
              {facResult.cloneReport.modifications.map((m:string,i:number)=><div key={i} className="text-[11px] font-mono text-purple-300/80">{m}</div>)}
            </div>
          </div>}

          {/* Live Logs */}
          {facLogs.length>0&&<details className="group">
            <summary className="text-sm font-semibold text-muted-foreground cursor-pointer hover:text-foreground">سجل التنفيذ الكامل ({facLogs.length} سطر)</summary>
            <div className="mt-2 bg-black/50 border border-border/30 rounded-xl p-3 max-h-60 overflow-y-auto font-mono text-[10px] text-muted-foreground space-y-0.5">
              {facLogs.map((l,i)=><div key={i} className={l.includes("[ERROR]")?"text-red-400":l.includes("[SECRET]")?"text-yellow-300":l.includes("[DONE]")?"text-emerald-300 font-bold":""}>{l}</div>)}
            </div>
          </details>}
        </div>}

        {/* ── Deep Firebase Audit Standalone Results ── */}
        {dfbResult&&!cpResult&&<div className="space-y-4">
          <div className="bg-gradient-to-r from-orange-900/40 to-red-900/40 border border-orange-500/30 rounded-2xl p-5">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <Flame className="w-8 h-8 text-orange-400"/>
                <div>
                  <h2 className="text-xl font-bold text-orange-300">تقرير Deep Firebase Audit</h2>
                  <p className="text-xs text-muted-foreground mt-1">الملف: <span className="text-orange-300 font-mono">{dfbResult.fileName}</span> · {new Date(dfbResult.generatedAt).toLocaleString("ar-EG")}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{setDfbResult(null);}} variant="outline" className="gap-2 border-orange-500/30 text-orange-300"><Undo2 className="w-4 h-4"/>تدقيق جديد</Button>
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(dfbResult,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`deep-firebase-audit-${Date.now()}.json`;a.click();URL.revokeObjectURL(url);}} variant="outline" className="gap-2 border-orange-500/30 text-orange-300"><Download className="w-4 h-4"/>تصدير JSON</Button>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-3">
            <div className={`p-4 rounded-xl border text-center ${dfbResult.summary?.riskLevel==="critical"?"bg-red-500/10 border-red-500/40":dfbResult.summary?.riskLevel==="high"?"bg-orange-500/10 border-orange-500/40":"bg-cyan-500/10 border-cyan-500/30"}`}>
              <div className={`text-2xl font-black ${dfbResult.summary?.riskLevel==="critical"?"text-red-400":dfbResult.summary?.riskLevel==="high"?"text-orange-400":"text-cyan-400"}`}>{dfbResult.summary?.riskLevel?.toUpperCase()}</div>
              <div className="text-[10px] text-muted-foreground mt-1">مستوى الخطورة</div>
            </div>
            <div className="p-4 rounded-xl border bg-orange-500/10 border-orange-500/30 text-center">
              <div className="text-3xl font-bold text-orange-400">{dfbResult.summary?.totalConfigs||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">إعدادات Firebase</div>
            </div>
            <div className="p-4 rounded-xl border bg-red-500/10 border-red-500/30 text-center">
              <div className="text-3xl font-bold text-red-400">{dfbResult.summary?.apiKeys?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">مفاتيح API</div>
            </div>
            <div className="p-4 rounded-xl border bg-yellow-500/10 border-yellow-500/30 text-center">
              <div className="text-3xl font-bold text-yellow-400">{dfbResult.summary?.databaseUrls?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">عناوين قواعد البيانات</div>
            </div>
            <div className="p-4 rounded-xl border bg-blue-500/10 border-blue-500/30 text-center">
              <div className="text-3xl font-bold text-blue-400">{dfbResult.summary?.storageBuckets?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Storage Buckets</div>
            </div>
            <div className="p-4 rounded-xl border bg-purple-500/10 border-purple-500/30 text-center">
              <div className="text-3xl font-bold text-purple-400">{dfbResult.summary?.serviceAccounts||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Service Accounts</div>
            </div>
            <div className="p-4 rounded-xl border bg-cyan-500/10 border-cyan-500/30 text-center">
              <div className="text-3xl font-bold text-cyan-400">{dfbResult.summary?.liveProbesRun||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">فحوصات LIVE</div>
            </div>
            <div className={`p-4 rounded-xl border text-center ${(dfbResult.summary?.liveVulnerabilities||0)>0?"bg-red-500/10 border-red-500/40":"bg-emerald-500/10 border-emerald-500/30"}`}>
              <div className={`text-3xl font-bold ${(dfbResult.summary?.liveVulnerabilities||0)>0?"text-red-400":"text-emerald-400"}`}>{dfbResult.summary?.liveVulnerabilities||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">ثغرات مباشرة</div>
            </div>
          </div>
          {dfbResult.summary?.projectIds?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-orange-500/20 rounded-xl px-4 py-3"><span className="text-xs text-orange-300 font-semibold">Firebase Project IDs:</span>{dfbResult.summary.projectIds.map((pid:string,i:number)=><code key={i} className="text-[11px] px-3 py-1 rounded-full bg-orange-500/10 border border-orange-500/30 text-orange-200 font-mono">{pid}</code>)}</div>}
          {dfbResult.summary?.apiKeys?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-red-500/20 rounded-xl px-4 py-3"><span className="text-xs text-red-300 font-semibold">API Keys:</span>{dfbResult.summary.apiKeys.map((k:string,i:number)=><code key={i} className="text-[11px] px-3 py-1 rounded-full bg-red-500/10 border border-red-500/30 text-red-200 font-mono">{k}</code>)}</div>}
          {dfbResult.summary?.databaseUrls?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-yellow-500/20 rounded-xl px-4 py-3"><span className="text-xs text-yellow-300 font-semibold">Database URLs:</span>{dfbResult.summary.databaseUrls.map((u:string,i:number)=><code key={i} className="text-[11px] px-3 py-1 rounded-full bg-yellow-500/10 border border-yellow-500/30 text-yellow-200 font-mono">{u}</code>)}</div>}
          {dfbResult.summary?.riskDetails?.length>0&&<div className="bg-black/30 rounded-xl p-4 space-y-1">{dfbResult.summary.riskDetails.map((d:string,i:number)=><div key={i} className="text-[11px] text-orange-200/80">{d}</div>)}</div>}
          {/* Live Probes Section */}
          {dfbResult.liveProbes?.length>0&&<div className="bg-gradient-to-r from-red-900/30 to-purple-900/30 border border-red-500/30 rounded-xl p-4 space-y-3">
            <div className="text-sm font-bold text-red-300 flex items-center gap-2"><Shield className="w-4 h-4"/>نتائج الفحص المباشر (LIVE Probes) — {dfbResult.liveProbes.length} اختبار</div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">{dfbResult.liveProbes.map((probe:any,i:number)=><div key={i} className={`rounded-lg border p-3 ${probe.accessible?"border-red-500/40 bg-red-500/10":"border-emerald-500/20 bg-emerald-500/5"}`}>
              <div className="flex items-center justify-between"><span className="text-[11px] font-semibold text-white">{probe.service}</span><span className={`text-[9px] px-2 py-0.5 rounded-full font-bold ${probe.accessible?"bg-red-500/30 text-red-300":"bg-emerald-500/20 text-emerald-300"}`}>{probe.accessible?"مكشوف":"محمي"}</span></div>
              <div className="text-[10px] text-muted-foreground mt-1 font-mono">{probe.url}</div>
              <div className="text-[10px] mt-1 text-orange-200/80">{probe.details}</div>
              {probe.data?.keys&&<div className="mt-1 flex flex-wrap gap-1">{probe.data.keys.slice(0,8).map((k:string,ki:number)=><code key={ki} className="text-[9px] px-1.5 py-0.5 rounded bg-black/40 border border-red-500/20 text-red-200">{k}</code>)}</div>}
              {probe.data?.files&&<div className="mt-1 flex flex-wrap gap-1">{probe.data.files.slice(0,5).map((f:string,fi:number)=><code key={fi} className="text-[9px] px-1.5 py-0.5 rounded bg-black/40 border border-blue-500/20 text-blue-200">{f}</code>)}</div>}
            </div>)}</div>
          </div>}

          <div className="space-y-3">
            <div className="text-sm font-semibold text-orange-300 flex items-center gap-2"><Layers className="w-4 h-4"/>طبقات الاستخراج والفحص ({dfbResult.layers?.length||12} طبقة)</div>
            {dfbResult.layers?.map((layer:any)=><div key={layer.layer} className={`rounded-xl border p-4 ${layer.status==="found"?(layer.layer>=8?"border-red-500/30 bg-red-500/5":"border-orange-500/30 bg-orange-500/5"):layer.status==="partial"?"border-yellow-500/20 bg-yellow-500/5":"border-border/20 bg-muted/5"}`}>
              <div className="flex items-center justify-between"><span className={`text-sm font-semibold ${layer.layer>=8?"text-red-200":"text-orange-200"}`}>{layer.layer}. {layer.name}</span><span className={`text-[10px] px-2 py-0.5 rounded-full ${layer.status==="found"?(layer.layer>=8?"bg-red-500/20 text-red-300":"bg-orange-500/20 text-orange-300"):layer.status==="partial"?"bg-yellow-500/20 text-yellow-300":"bg-muted/20 text-muted-foreground"}`}>{layer.status==="found"?"تم الاكتشاف":layer.status==="partial"?"جزئي":"فارغ"} ({layer.filesScanned} ملف)</span></div>
              {layer.findings?.length>0&&<div className="mt-2 bg-black/20 rounded-lg p-3 max-h-48 overflow-y-auto space-y-0.5">{layer.findings.map((f:string,fi:number)=><div key={fi} className={`text-[10px] font-mono ${f.includes("🔴")||f.includes("💀")?"text-red-300":f.includes("✅")||f.includes("🛡️")?"text-emerald-300":f.includes("⛓️")?"text-yellow-300":"text-muted-foreground"}`}>{f}</div>)}</div>}
            </div>)}
          </div>
          {dfbResult.configs?.length>0&&<div className="space-y-2">
            <div className="text-sm font-semibold text-orange-300 flex items-center gap-2"><Database className="w-4 h-4"/>جميع الإعدادات المكتشفة ({dfbResult.configs.length})</div>
            <div className="space-y-2">{dfbResult.configs.map((cfg:any,i:number)=><div key={i} className="bg-black/30 rounded-lg p-3 border border-orange-500/10 space-y-1">
              <div className="flex items-center gap-2"><span className={`text-[9px] px-2 py-0.5 rounded-full ${cfg.confidence==="high"?"bg-emerald-500/20 text-emerald-300":cfg.confidence==="medium"?"bg-yellow-500/20 text-yellow-300":"bg-red-500/20 text-red-300"}`}>Layer {cfg.layer} · {cfg.confidence}</span><span className="text-[10px] text-muted-foreground font-mono">{cfg.source}</span></div>
              {cfg.projectId&&<div className="text-[11px]"><span className="text-orange-300">Project:</span> <code className="text-orange-200">{cfg.projectId}</code></div>}
              {cfg.apiKey&&<div className="text-[11px]"><span className="text-red-300">API Key:</span> <code className="text-red-200">{cfg.apiKey}</code></div>}
              {cfg.databaseUrl&&<div className="text-[11px]"><span className="text-yellow-300">DB URL:</span> <code className="text-yellow-200">{cfg.databaseUrl}</code></div>}
              {cfg.storageBucket&&<div className="text-[11px]"><span className="text-blue-300">Storage:</span> <code className="text-blue-200">{cfg.storageBucket}</code></div>}
              {cfg.appId&&<div className="text-[11px]"><span className="text-violet-300">App ID:</span> <code className="text-violet-200">{cfg.appId}</code></div>}
            </div>)}</div>
          </div>}
        </div>}

        {/* ── PHASE 3: Results ── */}
        {cpMode==="apk"&&cpResult&&<>
          {/* Header with file info */}
          <div className="bg-gradient-to-r from-cyan-900/40 to-blue-900/40 border border-cyan-500/30 rounded-2xl p-5">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div>
                <h2 className="text-xl font-bold flex items-center gap-2"><Shield className="w-6 h-6 text-cyan-400"/>تقرير الفحص الموحد — 45 مرحلة (9 مجموعات A-I)</h2>
                <p className="text-xs text-muted-foreground mt-1">الملف: <span className="text-cyan-300 font-mono">{cpResult.fileName||cpFile?.name}</span> · {cpResult.fileSize?((cpResult.fileSize/1024/1024).toFixed(1)+" MB"):""} · {new Date(cpResult.generatedAt).toLocaleString("ar-EG")}</p>
              </div>
              <div className="flex items-center gap-2">
                <Button onClick={()=>{setCpResult(null);setCpFile(null);setCpStepsRevealed([]);setCpActiveStep(0);}} variant="outline" className="gap-2 border-cyan-500/30 text-cyan-300"><Undo2 className="w-4 h-4"/>اختبار جديد</Button>
                <Button onClick={()=>{const blob=new Blob([JSON.stringify(cpResult,null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`cloud-pentest-${Date.now()}.json`;a.click();URL.revokeObjectURL(url);}} variant="outline" className="gap-2 border-cyan-500/30 text-cyan-300"><Download className="w-4 h-4"/>تصدير JSON</Button>
                {cpResult.downloadId&&<Button onClick={()=>{const a=document.createElement("a");a.href=`/api/reverse/stream/download/${cpResult.downloadId}`;a.download=`unified-${cpFile?.name||"app.apk"}`;a.click();}} className="gap-2 bg-emerald-600 hover:bg-emerald-500"><Download className="w-4 h-4"/>تحميل APK</Button>}
              </div>
            </div>
          </div>

          {/* Risk Score Dashboard */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div className={`p-4 rounded-xl border text-center ${(cpResult.summary?.riskScore||0)>60?"bg-red-500/10 border-red-500/40 shadow-lg shadow-red-900/20":"bg-cyan-500/10 border-cyan-500/30"}`}>
              <div className={`text-4xl font-black ${(cpResult.summary?.riskScore||0)>60?"text-red-400":(cpResult.summary?.riskScore||0)>30?"text-yellow-400":"text-emerald-400"}`}>{cpResult.summary?.riskScore||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">درجة الخطورة /100</div>
              <div className={`text-[11px] mt-1 font-semibold ${(cpResult.summary?.riskScore||0)>60?"text-red-400":"text-emerald-400"}`}>{(cpResult.summary?.riskScore||0)>60?"خطر مرتفع":(cpResult.summary?.riskScore||0)>30?"خطر متوسط":"آمن نسبياً"}</div>
            </div>
            <div className="p-4 rounded-xl border bg-red-500/10 border-red-500/30 text-center">
              <div className="text-3xl font-bold text-red-400">{cpResult.summary?.criticalCount||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">ثغرات حرجة</div>
            </div>
            <div className="p-4 rounded-xl border bg-orange-500/10 border-orange-500/30 text-center">
              <div className="text-3xl font-bold text-orange-400">{cpResult.summary?.highCount||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">تحذيرات</div>
            </div>
            <div className="p-4 rounded-xl border bg-blue-500/10 border-blue-500/30 text-center">
              <div className="text-3xl font-bold text-blue-400">{cpResult.summary?.extractedKeys?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">مفاتيح مستخرجة</div>
            </div>
            <div className="p-4 rounded-xl border bg-violet-500/10 border-violet-500/30 text-center">
              <div className="text-3xl font-bold text-violet-400">{cpResult.summary?.extractedEndpoints?.length||0}</div>
              <div className="text-[10px] text-muted-foreground mt-1">نقاط دخول API</div>
            </div>
          </div>

          {/* Cloud Providers */}
          {cpResult.summary?.cloudProviders?.length>0&&<div className="flex items-center gap-2 flex-wrap bg-card/50 border border-border/50 rounded-xl px-4 py-3">
            <span className="text-xs text-muted-foreground font-semibold">تقنيات مكتشفة:</span>
            {cpResult.summary.cloudProviders.map((p:string,i:number)=><span key={i} className={`text-[11px] px-3 py-1 rounded-full font-medium ${p.startsWith("Firebase Project:")?"bg-orange-500/10 border border-orange-500/30 text-orange-300":"bg-cyan-500/10 border border-cyan-500/30 text-cyan-300"}`}>{p}</span>)}
          </div>}

          {/* Deep Firebase Audit Results */}
          {cpResult.deepFirebase&&cpResult.deepFirebase.configs.length>0&&<div className="bg-gradient-to-r from-orange-900/30 to-red-900/30 border border-orange-500/30 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2"><Flame className="w-5 h-5 text-orange-400"/><span className="text-sm font-bold text-orange-300">Deep Firebase Audit</span><span className="text-[10px] px-2 py-0.5 rounded-full bg-orange-500/20 border border-orange-500/30 text-orange-300">{cpResult.deepFirebase.summary.riskLevel}</span></div>
              <span className="text-[11px] text-muted-foreground">{cpResult.deepFirebase.summary.totalConfigs} إعدادات مكتشفة</span>
            </div>
            {cpResult.deepFirebase.summary.projectIds.length>0&&<div className="flex items-center gap-2 flex-wrap"><span className="text-[11px] text-orange-300 font-semibold">Project IDs:</span>{cpResult.deepFirebase.summary.projectIds.map((pid:string,i:number)=><code key={i} className="text-[11px] px-2 py-0.5 rounded bg-black/40 border border-orange-500/20 text-orange-200 font-mono">{pid}</code>)}</div>}
            {cpResult.deepFirebase.summary.apiKeys.length>0&&<div className="flex items-center gap-2 flex-wrap"><span className="text-[11px] text-red-300 font-semibold">API Keys:</span>{cpResult.deepFirebase.summary.apiKeys.map((k:string,i:number)=><code key={i} className="text-[11px] px-2 py-0.5 rounded bg-black/40 border border-red-500/20 text-red-200 font-mono">{k}</code>)}</div>}
            {cpResult.deepFirebase.summary.databaseUrls.length>0&&<div className="flex items-center gap-2 flex-wrap"><span className="text-[11px] text-yellow-300 font-semibold">Database URLs:</span>{cpResult.deepFirebase.summary.databaseUrls.map((u:string,i:number)=><code key={i} className="text-[11px] px-2 py-0.5 rounded bg-black/40 border border-yellow-500/20 text-yellow-200 font-mono">{u}</code>)}</div>}
            {cpResult.deepFirebase.summary.riskDetails.length>0&&<div className="bg-black/30 rounded-lg p-3 space-y-1">{cpResult.deepFirebase.summary.riskDetails.map((d:string,i:number)=><div key={i} className="text-[11px] text-orange-200/80">{d}</div>)}</div>}
            <div className="space-y-2">{cpResult.deepFirebase.layers.map((layer:any)=><div key={layer.layer} className={`rounded-lg border p-3 ${layer.status==="found"?"border-orange-500/30 bg-orange-500/5":layer.status==="partial"?"border-yellow-500/20 bg-yellow-500/5":"border-border/20 bg-muted/5"}`}>
              <div className="flex items-center justify-between"><span className="text-[11px] font-semibold text-orange-200">{layer.layer}. {layer.name}</span><span className={`text-[10px] px-2 py-0.5 rounded-full ${layer.status==="found"?"bg-orange-500/20 text-orange-300":layer.status==="partial"?"bg-yellow-500/20 text-yellow-300":"bg-muted/20 text-muted-foreground"}`}>{layer.status==="found"?"تم الاكتشاف":layer.status==="partial"?"جزئي":"فارغ"} ({layer.filesScanned} ملف)</span></div>
              {layer.findings.length>0&&<div className="mt-2 max-h-32 overflow-y-auto space-y-0.5">{layer.findings.map((f:string,fi:number)=><div key={fi} className="text-[10px] font-mono text-muted-foreground">{f}</div>)}</div>}
            </div>)}</div>
          </div>}

          {/* 7 Steps with full details */}
          <div className="space-y-3">
            <div className="text-sm font-semibold text-cyan-300 flex items-center gap-2"><Terminal className="w-4 h-4"/>الخطوات التنفيذية ({cpResult.steps?.length||45} خطوة)</div>
            {(cpResult.steps||[]).map((step:any)=>{
              const isOpen=cpExpanded.has(step.id);
              const statusColors:Record<string,string>={critical:"border-red-500/40 bg-red-500/5",warning:"border-orange-500/30 bg-orange-500/5",info:"border-blue-500/20 bg-blue-500/5",success:"border-emerald-500/30 bg-emerald-500/5"};
              const statusIcons:Record<string,string>={critical:"🔴",warning:"🟡",info:"🔵",success:"🟢"};
              const statusLabels:Record<string,string>={critical:"حرج",warning:"تحذير",info:"معلومة",success:"آمن"};
              return(<div key={step.id} className={`rounded-xl border overflow-hidden transition-all ${statusColors[step.status]||"border-border"}`}>
                <button onClick={()=>{const n=new Set(cpExpanded);if(n.has(step.id))n.delete(step.id);else n.add(step.id);setCpExpanded(n);}} className="w-full flex items-center gap-3 p-4 hover:bg-white/5 transition-all text-right">
                  <span className="w-10 h-10 rounded-full bg-muted/30 flex items-center justify-center text-sm font-bold text-cyan-400 shrink-0">{step.id}</span>
                  <div className="flex-1 text-right">
                    <div className="font-semibold text-sm">{step.title}</div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">{step.details}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] px-2 py-1 rounded-full border bg-muted/20 font-medium">{statusIcons[step.status]} {statusLabels[step.status]}</span>
                    <span className="text-[10px] text-muted-foreground bg-muted/10 px-2 py-0.5 rounded-full">{step.findings?.length||0} نتائج</span>
                    {isOpen?<ChevronDown className="w-4 h-4 text-muted-foreground"/>:<ChevronRight className="w-4 h-4 text-muted-foreground"/>}
                  </div>
                </button>
                {isOpen&&<div className="border-t border-border/30 p-4 space-y-3 bg-black/20">
                  {step.findings?.length>0&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-cyan-300 flex items-center gap-1"><Search className="w-3 h-3"/>الاكتشافات ({step.findings.length})</div>
                    <div className="bg-black/30 rounded-lg p-3 max-h-[400px] overflow-y-auto space-y-0.5">
                      {step.findings.map((f:string,i:number)=><div key={i} className={`text-xs font-mono leading-relaxed ${f.includes("CRITICAL")?"text-red-400 font-bold":f.includes("✅")&&(f.includes("[200]")||f.includes("IDOR")||f.includes("نجح"))?"text-emerald-400 font-semibold":f.includes("✅")?"text-emerald-300":f.includes("⚠️")?"text-orange-400":f.includes("🔑")?"text-yellow-300":f.includes("🔥")||f.includes("🚨")?"text-red-300 font-semibold":f.includes("═══")?"text-cyan-300 font-bold border-b border-cyan-800/30 pb-1 mb-1":f.includes("📊")?"text-blue-300 font-semibold":f.includes("👤")?"text-pink-300":f.includes("💸")||f.includes("💳")||f.includes("📤")||f.includes("📥")?"text-amber-300":f.includes("❌")?"text-red-400":f.includes("→")?"text-cyan-300/80":"text-muted-foreground"}`}>{f}</div>)}
                    </div>
                  </div>}
                  {step.commands?.length>0&&<div className="space-y-1">
                    <div className="text-[11px] font-semibold text-emerald-300 flex items-center gap-1"><Terminal className="w-3 h-3"/>أوامر التنفيذ ({step.commands.length})</div>
                    <div className="bg-black/40 rounded-lg p-3 max-h-48 overflow-y-auto space-y-2">
                      {step.commands.map((cmd:string,i:number)=><div key={i} className="flex items-start gap-2 group bg-black/30 rounded-lg px-3 py-2">
                        <span className="text-emerald-500 text-xs mt-0.5 shrink-0">$</span>
                        <code className="text-[11px] font-mono text-emerald-300 flex-1 break-all">{cmd}</code>
                        <button onClick={()=>{navigator.clipboard.writeText(cmd);toast.success("تم نسخ الأمر");}} className="opacity-0 group-hover:opacity-100 transition-opacity shrink-0 bg-emerald-500/10 hover:bg-emerald-500/20 rounded p-1"><Copy className="w-3 h-3 text-emerald-400"/></button>
                      </div>)}
                    </div>
                  </div>}
                  {step.pythonScript&&<div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="text-[11px] font-semibold text-amber-300 flex items-center gap-1"><Code className="w-3 h-3"/>السكريبت المتكامل (Python)</div>
                      <button onClick={()=>{navigator.clipboard.writeText(step.pythonScript);toast.success("تم نسخ السكريبت الكامل");}} className="text-[10px] px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 hover:bg-amber-500/20 flex items-center gap-1"><Copy className="w-3 h-3"/>نسخ السكريبت الكامل</button>
                    </div>
                    <div className="bg-black/50 rounded-lg p-3 max-h-80 overflow-y-auto border border-amber-500/20">
                      <pre className="text-[10px] font-mono text-amber-200/80 whitespace-pre-wrap leading-relaxed">{step.pythonScript}</pre>
                    </div>
                    <div className="flex gap-2">
                      <button onClick={()=>{const blob=new Blob([step.pythonScript],{type:"text/x-python"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="pentest_auto.py";a.click();URL.revokeObjectURL(url);}} className="text-[10px] px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 hover:bg-amber-500/20 flex items-center gap-1"><Download className="w-3 h-3"/>تحميل pentest_auto.py</button>
                    </div>
                  </div>}
                </div>}
              </div>);
            })}
          </div>

          {/* Secret Validations Table (حقيقي/وهمي) */}
          {cpResult.secretValidations?.length>0&&<div className="bg-gradient-to-r from-yellow-900/20 to-orange-900/20 border border-yellow-500/30 rounded-xl p-4 space-y-3">
            <div className="text-sm font-semibold flex items-center gap-2"><Key className="w-4 h-4 text-yellow-400"/>اختبار المفاتيح — حقيقي/وهمي ({cpResult.secretValidations.length} مفتاح)</div>
            <div className="grid grid-cols-5 gap-2 text-center">
              <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30"><div className="text-xl font-bold text-emerald-400">{cpResult.secretValidations.filter((v:any)=>v.status==="valid").length}</div><div className="text-[10px] text-emerald-300">حقيقي</div></div>
              <div className="p-2 rounded-lg bg-red-500/10 border border-red-500/30"><div className="text-xl font-bold text-red-400">{cpResult.secretValidations.filter((v:any)=>v.status==="invalid").length}</div><div className="text-[10px] text-red-300">وهمي</div></div>
              <div className="p-2 rounded-lg bg-yellow-500/10 border border-yellow-500/30"><div className="text-xl font-bold text-yellow-400">{cpResult.secretValidations.filter((v:any)=>v.status==="partial").length}</div><div className="text-[10px] text-yellow-300">جزئي</div></div>
              <div className="p-2 rounded-lg bg-gray-500/10 border border-gray-500/30"><div className="text-xl font-bold text-gray-400">{cpResult.secretValidations.filter((v:any)=>v.status==="expired").length}</div><div className="text-[10px] text-gray-300">منتهي</div></div>
              <div className="p-2 rounded-lg bg-blue-500/10 border border-blue-500/30"><div className="text-xl font-bold text-blue-400">{cpResult.secretValidations.filter((v:any)=>v.status==="unknown").length}</div><div className="text-[10px] text-blue-300">غير مؤكد</div></div>
            </div>
            <div className="max-h-64 overflow-y-auto space-y-2">
              {cpResult.secretValidations.map((v:any,i:number)=><div key={i} className={`rounded-lg border p-3 ${v.status==="valid"?"border-emerald-500/40 bg-emerald-500/5":v.status==="invalid"?"border-red-500/30 bg-red-500/5":v.status==="partial"?"border-yellow-500/30 bg-yellow-500/5":"border-border/30 bg-card/30"}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold">{v.status==="valid"?"✅":"❌"} {v.service} — {v.type}</span>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${v.status==="valid"?"bg-emerald-500/20 text-emerald-300":v.status==="invalid"?"bg-red-500/20 text-red-300":"bg-yellow-500/20 text-yellow-300"}`}>{v.status==="valid"?"حقيقي":v.status==="invalid"?"وهمي":v.status==="partial"?"جزئي":v.status==="expired"?"منتهي":"غير مؤكد"}</span>
                </div>
                <div className="text-[11px] text-muted-foreground mt-1 font-mono">{v.value?.slice(0,40)}...</div>
                <div className="text-[11px] mt-1">{v.liveProof}</div>
              </div>)}
            </div>
          </div>}

          {/* Cloud Exploits Report */}
          {cpResult.cloudExploits?.length>0&&<div className="bg-gradient-to-r from-red-900/20 to-pink-900/20 border border-red-500/30 rounded-xl p-4 space-y-3">
            <div className="text-sm font-semibold flex items-center gap-2"><Cloud className="w-4 h-4 text-red-400"/>استغلال السحابة ({cpResult.cloudExploits.length} اختبار — {cpResult.cloudExploits.filter((e:any)=>e.accessible).length} ثغرة)</div>
            <div className="max-h-64 overflow-y-auto space-y-2">
              {cpResult.cloudExploits.map((e:any,i:number)=><div key={i} className={`rounded-lg border p-3 ${e.accessible?"border-red-500/40 bg-red-500/5":"border-border/30 bg-card/30"}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold">{e.accessible?"🔓":"🔒"} {e.service}</span>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${e.accessible?"bg-red-500/20 text-red-300":"bg-emerald-500/20 text-emerald-300"}`}>{e.accessible?"مكشوف!":"محمي"}</span>
                </div>
                <div className="text-[11px] text-muted-foreground mt-1 font-mono">{e.url}</div>
                <div className="text-[11px] mt-1">{e.details}</div>
              </div>)}
            </div>
          </div>}

          {/* Extracted Endpoints */}
          {cpResult.summary?.extractedEndpoints?.length>0&&<div className="bg-card/70 border border-border rounded-xl p-4 space-y-2">
            <div className="text-sm font-semibold flex items-center gap-2"><Globe className="w-4 h-4 text-violet-400"/>نقاط الدخول المكتشفة ({cpResult.summary.extractedEndpoints.length})</div>
            <div className="max-h-48 overflow-y-auto space-y-1">
              {cpResult.summary.extractedEndpoints.slice(0,30).map((url:string,i:number)=><div key={i} className="flex items-center gap-2 group bg-black/20 rounded-lg px-3 py-1.5">
                <Globe className="w-3 h-3 text-violet-400 shrink-0"/>
                <code className="text-[11px] font-mono text-violet-300 break-all flex-1">{url}</code>
                <button onClick={()=>{navigator.clipboard.writeText(url);toast.success("تم النسخ");}} className="opacity-0 group-hover:opacity-100 transition-opacity shrink-0"><Copy className="w-3 h-3 text-muted-foreground hover:text-white"/></button>
              </div>)}
            </div>
          </div>}

          {/* ══ Unified APK Scan: Web Pentest Results ══ */}
          {cpResult.webPentest&&cpResult.webPentest.summary&&<div className="bg-gradient-to-r from-violet-900/30 to-purple-900/30 border-2 border-violet-500/40 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <h3 className="text-lg font-bold text-violet-300 flex items-center gap-2"><Globe className="w-5 h-5"/>نتائج فحص الويب على backends المستخرجة (25 خطوة Cipher-7)</h3>
              <span className={`text-sm px-3 py-1 rounded-full font-semibold ${cpResult.webPentest.summary.riskScore>60?"bg-red-500/20 border border-red-500/40 text-red-300":"bg-emerald-500/20 border border-emerald-500/40 text-emerald-300"}`}>خطورة الويب: {cpResult.webPentest.summary.riskScore}/100</span>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl text-center border bg-red-500/10 border-red-500/30">
                <div className="text-2xl font-bold text-red-400">{cpResult.webPentest.exposedSecrets?.secrets?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">أسرار الويب</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-orange-500/10 border-orange-500/30">
                <div className="text-2xl font-bold text-orange-400">{cpResult.backendExposures?.totalBackendExposures||0}</div>
                <div className="text-[10px] text-muted-foreground">Backend Exposures</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-violet-500/10 border-violet-500/30">
                <div className="text-2xl font-bold text-violet-400">{cpResult.webPentest.crawler?.pages?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">صفحات مزحوفة</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-blue-500/10 border-blue-500/30">
                <div className="text-2xl font-bold text-blue-400">{cpResult.webPentest.steps?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">خطوات منفذة</div>
              </div>
            </div>
            {/* Backend Exposures Details */}
            {cpResult.backendExposures&&cpResult.backendExposures.totalBackendExposures>0&&<div className="bg-black/30 rounded-xl p-4 space-y-2">
              <div className="text-sm font-bold text-red-300">Backend Exposures ({cpResult.backendExposures.totalBackendExposures})</div>
              {cpResult.backendExposures.forcedBrowsing?.length>0&&<div className="space-y-1">
                <div className="text-xs text-orange-300 font-semibold">Forced Browsing ({cpResult.backendExposures.forcedBrowsing.length}):</div>
                {cpResult.backendExposures.forcedBrowsing.slice(0,10).map((fb:any,i:number)=><div key={i} className="text-[11px] font-mono text-orange-200/80 bg-black/20 rounded px-2 py-1">{fb.severity} | {fb.url} → {fb.extractedSecrets?.length||0} أسرار</div>)}
              </div>}
              {cpResult.backendExposures.lfiResults?.length>0&&<div className="space-y-1">
                <div className="text-xs text-red-300 font-semibold">LFI ({cpResult.backendExposures.lfiResults.length}):</div>
                {cpResult.backendExposures.lfiResults.slice(0,10).map((lfi:any,i:number)=><div key={i} className="text-[11px] font-mono text-red-200/80 bg-black/20 rounded px-2 py-1">{lfi.severity} | {lfi.url}</div>)}
              </div>}
              {cpResult.backendExposures.ssrfResults?.length>0&&<div className="space-y-1">
                <div className="text-xs text-purple-300 font-semibold">SSRF ({cpResult.backendExposures.ssrfResults.length}):</div>
                {cpResult.backendExposures.ssrfResults.slice(0,10).map((ssrf:any,i:number)=><div key={i} className="text-[11px] font-mono text-purple-200/80 bg-black/20 rounded px-2 py-1">{ssrf.severity} | {ssrf.url}</div>)}
              </div>}
            </div>}
            {/* Web Pentest Steps */}
            {cpResult.webPentest.steps&&cpResult.webPentest.steps.length>0&&<details className="group">
              <summary className="text-xs font-semibold text-violet-300 cursor-pointer hover:text-violet-200">عرض خطوات فحص الويب ({cpResult.webPentest.steps.length} خطوة)</summary>
              <div className="mt-2 space-y-1 max-h-60 overflow-y-auto">
                {cpResult.webPentest.steps.map((ws:any,i:number)=><div key={i} className={`text-[11px] font-mono rounded px-2 py-1 ${ws.status==="critical"?"text-red-300 bg-red-500/5":ws.status==="warning"?"text-orange-300 bg-orange-500/5":"text-muted-foreground bg-black/20"}`}>{ws.id}. {ws.title} [{ws.status}] — {ws.findings?.length||0} نتائج</div>)}
              </div>
            </details>}
          </div>}

          {/* ══ Unified APK Scan: Headless Browser Results ══ */}
          {cpResult.headlessBrowser&&cpResult.headlessBrowser.success&&<div className="bg-gradient-to-r from-orange-900/30 to-amber-900/30 border-2 border-orange-500/40 rounded-2xl p-5 space-y-4">
            <h3 className="text-lg font-bold text-orange-300 flex items-center gap-2"><Monitor className="w-5 h-5"/>نتائج Headless Browser (Puppeteer)</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl text-center border bg-sky-500/10 border-sky-500/30">
                <div className="text-2xl font-bold text-sky-300">{cpResult.headlessBrowser.network?.totalRequests||0}</div>
                <div className="text-[10px] text-muted-foreground">طلبات شبكة</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-orange-500/10 border-orange-500/30">
                <div className="text-2xl font-bold text-orange-300">{cpResult.headlessBrowser.apis?.discovered?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">APIs مكتشفة</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-yellow-500/10 border-yellow-500/30">
                <div className="text-2xl font-bold text-yellow-300">{cpResult.headlessBrowser.jsRuntime?.totalEvents||0}</div>
                <div className="text-[10px] text-muted-foreground">JS Runtime Events</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-red-500/10 border-red-500/30">
                <div className="text-2xl font-bold text-red-300">{(cpResult.headlessBrowser.security?.mixedContent?.length||0)+(cpResult.headlessBrowser.security?.exposedSourceMaps?.length||0)}</div>
                <div className="text-[10px] text-muted-foreground">مشاكل أمنية</div>
              </div>
            </div>
            {cpResult.headlessBrowser.apis?.discovered?.length>0&&<details className="group">
              <summary className="text-xs font-semibold text-orange-300 cursor-pointer hover:text-orange-200">APIs مكتشفة ({cpResult.headlessBrowser.apis.discovered.length})</summary>
              <div className="mt-2 max-h-40 overflow-y-auto space-y-1">
                {cpResult.headlessBrowser.apis.discovered.map((api:any,i:number)=><div key={i} className="text-[11px] font-mono text-orange-200/80 bg-black/20 rounded px-2 py-1">{api.method||"GET"} {api.url}</div>)}
              </div>
            </details>}
          </div>}

          {/* ══ Unified APK Scan: Clone Report ══ */}
          {cpResult.cloneReport&&<div className="bg-gradient-to-r from-emerald-900/30 to-teal-900/30 border-2 border-emerald-500/40 rounded-2xl p-5 space-y-4">
            <h3 className="text-lg font-bold text-emerald-300 flex items-center gap-2"><Layers className="w-5 h-5"/>تقرير التعديل وإعادة البناء</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className={`p-3 rounded-xl text-center border ${cpResult.cloneReport.signatureVerified?"bg-emerald-500/10 border-emerald-500/30":"bg-red-500/10 border-red-500/30"}`}>
                <div className={`text-2xl font-bold ${cpResult.cloneReport.signatureVerified?"text-emerald-300":"text-red-300"}`}>{cpResult.cloneReport.signatureVerified?"V1+V2+V3":"فشل"}</div>
                <div className="text-[10px] text-muted-foreground">التوقيع الرقمي</div>
              </div>
              <div className={`p-3 rounded-xl text-center border ${cpResult.cloneReport.zipIntegrity?"bg-emerald-500/10 border-emerald-500/30":"bg-red-500/10 border-red-500/30"}`}>
                <div className={`text-2xl font-bold ${cpResult.cloneReport.zipIntegrity?"text-emerald-300":"text-red-300"}`}>{cpResult.cloneReport.zipIntegrity?"سليم":"خطأ"}</div>
                <div className="text-[10px] text-muted-foreground">سلامة ZIP</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-violet-500/10 border-violet-500/30">
                <div className="text-2xl font-bold text-violet-300">{cpResult.cloneReport.premiumMethodsPatched}</div>
                <div className="text-[10px] text-muted-foreground">Premium معدّل</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-sky-500/10 border-sky-500/30">
                <div className="text-2xl font-bold text-sky-300">{cpResult.cloneReport.loginBypassed?"نعم":"لا"}</div>
                <div className="text-[10px] text-muted-foreground">تجاوز تسجيل الدخول</div>
              </div>
            </div>
            {cpResult.cloneReport.modifications?.length>0&&<details className="group">
              <summary className="text-xs font-semibold text-emerald-300 cursor-pointer hover:text-emerald-200">التعديلات المطبقة ({cpResult.cloneReport.modifications.length})</summary>
              <div className="mt-2 max-h-40 overflow-y-auto space-y-1">
                {cpResult.cloneReport.modifications.map((m:string,i:number)=><div key={i} className="text-[11px] text-emerald-200/80 bg-black/20 rounded px-2 py-1">{m}</div>)}
              </div>
            </details>}
          </div>}

          {/* ══ Unified APK Scan: Pipeline Phases ══ */}
          {cpResult.phases&&cpResult.phases.length>0&&<details className="group">
            <summary className="text-sm font-semibold text-cyan-300 cursor-pointer hover:text-cyan-200 flex items-center gap-2"><Terminal className="w-4 h-4"/>مراحل Pipeline الموحد ({cpResult.phases.length} مراحل)</summary>
            <div className="mt-3 space-y-2">
              {cpResult.phases.map((ph:any)=><div key={ph.phase} className={`rounded-xl border p-4 ${ph.status==="success"?"border-emerald-500/30 bg-emerald-500/5":ph.status==="warning"?"border-orange-500/30 bg-orange-500/5":"border-red-500/30 bg-red-500/5"}`}>
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold">{ph.phase}. {ph.name}</span>
                  <div className="flex items-center gap-2">
                    <span className={`text-[10px] px-2 py-0.5 rounded-full ${ph.status==="success"?"bg-emerald-500/20 text-emerald-300":ph.status==="warning"?"bg-orange-500/20 text-orange-300":"bg-red-500/20 text-red-300"}`}>{ph.status}</span>
                    <span className="text-[10px] text-muted-foreground">{(ph.duration/1000).toFixed(1)}s</span>
                  </div>
                </div>
                {ph.details?.length>0&&<div className="mt-2 space-y-0.5 max-h-32 overflow-y-auto">
                  {ph.details.map((d:string,i:number)=><div key={i} className="text-[11px] text-muted-foreground">{d}</div>)}
                </div>}
              </div>)}
            </div>
          </details>}

          {/* AI Report */}
          {cpResult.report&&<div className="space-y-2">
            <button onClick={()=>setCpShowReport(r=>!r)} className="w-full flex items-center gap-2 text-sm font-semibold text-cyan-300 hover:text-cyan-200 transition-colors bg-card/50 border border-cyan-500/20 rounded-xl px-4 py-3">
              <BookOpen className="w-5 h-5"/><span className="flex-1 text-right">التقرير الاحترافي بالذكاء الاصطناعي</span>
              {cpShowReport?<ChevronDown className="w-4 h-4"/>:<ChevronRight className="w-4 h-4"/>}
            </button>
            {cpShowReport&&<div className="bg-card/70 backdrop-blur-sm border border-cyan-500/20 rounded-xl p-6 max-h-[500px] overflow-y-auto">
              <div className="prose prose-invert prose-sm max-w-none text-sm leading-relaxed whitespace-pre-wrap">{cpResult.report}</div>
              <div className="flex gap-2 mt-4 pt-3 border-t border-border/30">
                <Button onClick={()=>{navigator.clipboard.writeText(cpResult.report);toast.success("تم نسخ التقرير");}} variant="outline" className="gap-2 text-xs"><Copy className="w-3 h-3"/>نسخ التقرير</Button>
                <Button onClick={()=>{const blob=new Blob([cpResult.report],{type:"text/markdown"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`pentest-report-${Date.now()}.md`;a.click();URL.revokeObjectURL(url);}} variant="outline" className="gap-2 text-xs"><Download className="w-3 h-3"/>تحميل التقرير</Button>
              </div>
            </div>}
          </div>}

          {/* ══ CLONE RESULT (inside unified results) ══ */}
          {cloneResult&&wpResult&&<div className="bg-gradient-to-r from-emerald-900/30 to-teal-900/30 border-2 border-emerald-500/40 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <h3 className="text-lg font-bold text-emerald-300 flex items-center gap-2"><Layers className="w-5 h-5"/>نتائج الاستنساخ (مع بيانات الفحص الموحد)</h3>
              <div className="flex items-center gap-2">
                <Button onClick={downloadClonedHtml} variant="outline" size="sm" className="gap-2 border-emerald-500/30 text-emerald-300"><Download className="w-4 h-4"/>تحميل النسخة (HTML)</Button>
                <Button onClick={()=>setCloneResult(null)} variant="outline" size="sm" className="gap-2 border-red-500/30 text-red-300"><X className="w-4 h-4"/>إغلاق</Button>
              </div>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
              <div className="p-3 rounded-xl text-center border bg-emerald-500/10 border-emerald-500/30">
                <div className="text-2xl font-bold text-emerald-300">{cloneResult.totalFiles}</div>
                <div className="text-[10px] text-muted-foreground">ملفات مستنسخة</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-teal-500/10 border-teal-500/30">
                <div className="text-2xl font-bold text-teal-300">{cloneResult.totalSizeFormatted}</div>
                <div className="text-[10px] text-muted-foreground">الحجم الكلي</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-cyan-500/10 border-cyan-500/30">
                <div className="text-2xl font-bold text-cyan-300">{cloneResult.technologies?.length||0}</div>
                <div className="text-[10px] text-muted-foreground">تقنيات مكتشفة</div>
              </div>
              <div className="p-3 rounded-xl text-center border bg-blue-500/10 border-blue-500/30">
                <div className="text-2xl font-bold text-blue-300">{cloneResult.files?.filter((f:any)=>f.type==="js").length||0}</div>
                <div className="text-[10px] text-muted-foreground">ملفات JavaScript</div>
              </div>
              {cloneResult.intelUsed&&<div className="p-3 rounded-xl text-center border bg-purple-500/10 border-purple-500/30">
                <div className="text-2xl font-bold text-purple-300">{cloneResult.intelUsed.totalIntelUrls}</div>
                <div className="text-[10px] text-muted-foreground">موارد من الفحص</div>
              </div>}
            </div>
            {cloneResult.intelUsed&&cloneResult.intelUsed.totalIntelUrls>0&&<div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-emerald-300 font-semibold">بيانات الفحص المستخدمة:</span>
              {cloneResult.intelUsed.networkResources>0&&<span className="text-[11px] px-3 py-1 rounded-full bg-sky-500/10 border border-sky-500/30 text-sky-300">شبكة: {cloneResult.intelUsed.networkResources}</span>}
              {cloneResult.intelUsed.crawledPages>0&&<span className="text-[11px] px-3 py-1 rounded-full bg-purple-500/10 border border-purple-500/30 text-purple-300">صفحات: {cloneResult.intelUsed.crawledPages}</span>}
              {cloneResult.intelUsed.apiEndpoints>0&&<span className="text-[11px] px-3 py-1 rounded-full bg-orange-500/10 border border-orange-500/30 text-orange-300">APIs: {cloneResult.intelUsed.apiEndpoints}</span>}
            </div>}
            {cloneResult.technologies?.length>0&&<div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-muted-foreground">التقنيات:</span>
              {cloneResult.technologies.map((t:string,i:number)=><span key={i} className="text-[11px] px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">{t}</span>)}
            </div>}
            <div className="space-y-1 max-h-60 overflow-y-auto">
              <div className="text-sm font-semibold text-emerald-300 mb-2">الملفات المستنسخة:</div>
              {cloneResult.files?.map((f:any,i:number)=>(
                <div key={i} className="flex items-center justify-between bg-muted/10 rounded-lg px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${f.type==="html"?"bg-orange-400":f.type==="js"?"bg-yellow-400":f.type==="css"?"bg-blue-400":f.type==="font"?"bg-purple-400":f.type==="image"?"bg-green-400":"bg-gray-400"}`}/>
                    <span className="font-mono text-muted-foreground">{f.path}</span>
                  </div>
                  <span className="text-muted-foreground">{f.size>1024?(f.size/1024).toFixed(1)+" KB":f.size+" B"}</span>
                </div>
              ))}
            </div>
          </div>}

          <div className="text-center text-[10px] text-muted-foreground border-t border-border/30 pt-3 mt-2">
            ⚠️ الاستخدام الأكاديمي فقط — اختبار الاختراق الأخلاقي ضمن بيئة مرخصة وبموافقة مسبقة
          </div>
        </>}
      </div>}

      {tab==="strix"&&<StrixPanel prefill={strixPrefill} onConsumePrefill={()=>setStrixPrefill(null)} onFindings={setStrixFindings}/>}

      {/* ═══ TAB 8: UNIFIED REPORT ═══ */}
      {tab==="report"&&<div className="flex-1 flex flex-col gap-4 min-h-0 overflow-y-auto" dir="rtl">
        <div className="flex items-center justify-between flex-wrap gap-3 p-4 rounded-xl bg-gradient-to-l from-cyan-500/10 to-blue-500/5 border border-cyan-500/20">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-cyan-500/15 border border-cyan-500/30"><FileOutput className="w-6 h-6 text-cyan-400"/></div>
            <div>
              <div className="text-base font-bold">التقرير الموحّد</div>
              <div className="text-xs text-muted-foreground">يجمع ثغرات كل الأقسام: تحليل · استخبارات · استنساخ · اختراق سحابي · Strix</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button onClick={()=>exportUnifiedReport("md")} size="sm" variant="outline" className="h-8 gap-1 text-xs"><FileText className="w-3.5 h-3.5"/>Markdown</Button>
            <Button onClick={()=>exportUnifiedReport("json")} size="sm" variant="outline" className="h-8 gap-1 text-xs"><FileJson className="w-3.5 h-3.5"/>JSON</Button>
          </div>
        </div>
        {(()=>{ const c=unifiedFindings.reduce((a,f)=>{a[f.severity]=(a[f.severity]||0)+1;return a;},{} as Record<string,number>); const cells=[["critical","حرج","text-red-300 border-red-500/30 bg-red-500/10"],["high","عالٍ","text-orange-300 border-orange-500/30 bg-orange-500/10"],["medium","متوسط","text-yellow-300 border-yellow-500/30 bg-yellow-500/10"],["low","منخفض","text-emerald-300 border-emerald-500/30 bg-emerald-500/10"],["info","معلومة","text-gray-300 border-gray-500/30 bg-gray-500/10"]] as const; return(
          <div className="grid grid-cols-3 md:grid-cols-5 gap-2">
            {cells.map(([k,l,cls])=><div key={k} className={`p-3 rounded-xl border text-center ${cls}`}><div className="text-2xl font-bold">{c[k]||0}</div><div className="text-xs">{l}</div></div>)}
          </div>); })()}
        {unifiedFindings.length===0?
          <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground text-sm py-12"><Shield className="w-10 h-10 mb-3 opacity-20"/><p>لا ثغرات مُجمّعة بعد — شغّل فحصاً في أي قسم (تحليل، استخبارات، اختراق سحابي، أو Strix).</p></div>
          :<div className="rounded-xl border border-border/50 divide-y divide-border/30">
            {unifiedFindings.map((f,i)=><div key={i} className="p-3 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`text-[10px] px-2 py-0.5 rounded-full border ${sevColor(f.severity)}`}>{f.severity}</span>
                <span className="text-sm font-semibold break-words">{f.title}</span>
                <span className="mr-auto text-[10px] px-2 py-0.5 rounded-full bg-muted/30 border border-border/50 text-muted-foreground shrink-0">{f.source}</span>
              </div>
              {f.detail&&<div className="text-xs text-muted-foreground whitespace-pre-wrap break-words">{f.detail}</div>}
            </div>)}
          </div>}
      </div>}

      {/* Native (.so) analysis result dialog */}
      <Dialog open={nativeOpen} onOpenChange={setNativeOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto" dir="rtl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Cpu className="w-5 h-5 text-blue-400"/>تحليل native — {nativeInfo?._name||""}</DialogTitle>
            <DialogDescription>تحليل مكتبة ELF/‎.so عبر readelf · nm · strings</DialogDescription>
          </DialogHeader>
          {nativeLoading?<div className="flex items-center gap-3 justify-center py-12 text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin text-blue-400"/>يحلّل المكتبة...</div>
          :nativeInfo?<div className="space-y-3 text-sm">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {([["المعمارية",nativeInfo.arch],["النوع",nativeInfo.elfType],["الفئة",nativeInfo.elfClass],["SONAME",nativeInfo.soname]] as const).filter(([,v])=>v).map(([l,v])=><div key={l} className="bg-muted/20 rounded-lg p-2 border border-border/50 text-center"><div className="text-[10px] text-muted-foreground">{l}</div><div className="text-xs font-mono text-blue-300 truncate" title={String(v)}>{String(v)}</div></div>)}
            </div>
            {nativeInfo.fileType&&<div className="text-[11px] font-mono text-muted-foreground bg-muted/20 rounded px-2 py-1.5 break-all">{nativeInfo.fileType}</div>}
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="bg-blue-500/10 border border-blue-500/30 rounded-lg p-2"><div className="text-lg font-bold text-blue-300">{nativeInfo.exportedSymbols?.length||0}</div><div className="text-[10px] text-muted-foreground">رموز مصدّرة</div></div>
              <div className="bg-violet-500/10 border border-violet-500/30 rounded-lg p-2"><div className="text-lg font-bold text-violet-300">{nativeInfo.importedSymbols?.length||0}</div><div className="text-[10px] text-muted-foreground">رموز مستوردة</div></div>
              <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-lg p-2"><div className="text-lg font-bold text-emerald-300">{nativeInfo.jniMethods?.length||0}</div><div className="text-[10px] text-muted-foreground">دوال JNI</div></div>
            </div>
            {nativeInfo.neededLibs?.length>0&&<div><div className="text-xs font-semibold mb-1">مكتبات مطلوبة ({nativeInfo.neededLibs.length})</div><div className="flex flex-wrap gap-1">{nativeInfo.neededLibs.map((l:string,i:number)=><span key={i} className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted/30 border border-border/50 text-muted-foreground">{l}</span>)}</div></div>}
            {nativeInfo.jniMethods?.length>0&&<div><div className="text-xs font-semibold mb-1 text-emerald-300">دوال JNI</div><div className="max-h-40 overflow-y-auto space-y-0.5">{nativeInfo.jniMethods.map((s:string,i:number)=><div key={i} className="text-[10px] font-mono text-emerald-200/80 bg-black/20 rounded px-2 py-1 truncate" title={s}>{s}</div>)}</div></div>}
            {nativeInfo.interestingStrings?.length>0&&<div><div className="text-xs font-semibold mb-1 text-amber-300">نصوص مثيرة للاهتمام ({nativeInfo.interestingStrings.length})</div><div className="max-h-40 overflow-y-auto space-y-0.5">{nativeInfo.interestingStrings.map((s:string,i:number)=><div key={i} className="text-[10px] font-mono text-amber-200/80 bg-black/20 rounded px-2 py-1 truncate" title={s}>{s}</div>)}</div></div>}
            {nativeInfo.exportedSymbols?.length>0&&<details><summary className="text-xs font-semibold text-blue-300 cursor-pointer">كل الرموز المصدّرة ({nativeInfo.exportedSymbols.length})</summary><div className="mt-1 max-h-48 overflow-y-auto space-y-0.5">{nativeInfo.exportedSymbols.map((s:string,i:number)=><div key={i} className="text-[10px] font-mono text-muted-foreground bg-black/20 rounded px-2 py-0.5 truncate" title={s}>{s}</div>)}</div></details>}
            {!nativeInfo.arch&&!nativeInfo.exportedSymbols?.length&&<div className="text-center text-muted-foreground py-6 text-xs">تعذّر استخراج بيانات — قد لا يكون ملف ELF صالح أو الأدوات غير متاحة.</div>}
          </div>:null}
        </DialogContent>
      </Dialog>

    </div>
  </DashboardLayout>);
}

// ═══════════════════════════════════════════════════════════════════════════
// Strix — autonomous AI pentest agents (usestrix/strix) running on the owner's
// PC, driven through /api/strix/* → Cloudflare tunnel → local engine (Docker).
// Nothing simulated: every scan runs the real `strix` agents and returns real,
// validated findings.
// ═══════════════════════════════════════════════════════════════════════════
type StrixEngine={online:boolean;registeredAt:number|null;host:string|null};
type StrixHealth={ok:boolean;strix?:string|null;docker?:boolean;omniroute?:boolean;llm?:string;error?:string};
type StrixFinding={title?:string;severity?:string;description?:string;[k:string]:any};

function sevColor(s?:string){
  const k=(s||"").toLowerCase();
  if(k.includes("crit"))return"bg-red-600/20 text-red-300 border-red-600/40";
  if(k.includes("high"))return"bg-orange-500/20 text-orange-300 border-orange-500/40";
  if(k.includes("med"))return"bg-amber-500/20 text-amber-300 border-amber-500/40";
  if(k.includes("low"))return"bg-sky-500/20 text-sky-300 border-sky-500/40";
  return"bg-muted/30 text-muted-foreground border-border/50";
}

function StrixPanel({prefill,onConsumePrefill,onFindings}:{prefill?:StrixPrefill|null;onConsumePrefill?:()=>void;onFindings?:(f:StrixFinding[])=>void}){
  const [engine,setEngine]=useState<StrixEngine|null>(null);
  const [health,setHealth]=useState<StrixHealth|null>(null);
  const [checking,setChecking]=useState(false);
  const [target,setTarget]=useState("");
  const [targetType,setTargetType]=useState<"url"|"domain"|"ip"|"path"|"apispec">("url");
  const [instruction,setInstruction]=useState("");
  const [model,setModel]=useState("openai/gemini/gemini-3.8-flash");
  const [scanMode,setScanMode]=useState("");
  const [files,setFiles]=useState<{name:string;dataB64:string;size:number}[]>([]);
  const [srcFiles,setSrcFiles]=useState<{path:string;contentB64:string}[]>([]);
  const [pendingAuto,setPendingAuto]=useState(false);
  const [scanId,setScanId]=useState<string|null>(null);
  const [status,setStatus]=useState<string>("idle");   // idle|running|done|failed|stopped
  const [logs,setLogs]=useState<string[]>([]);
  const [findings,setFindings]=useState<StrixFinding[]>([]);
  const esRef=useRef<EventSource|null>(null);
  const logRef=useRef<HTMLDivElement|null>(null);

  const refreshEngine=useCallback(async()=>{
    setChecking(true);
    try{
      const e=await fetch("/api/strix/engine").then(r=>r.json());
      setEngine(e);
      if(e?.online){
        try{ const h=await fetch("/api/strix/health").then(r=>r.json()); setHealth(h); }
        catch{ setHealth({ok:false,error:"تعذّر الوصول إلى المحرك"}); }
      } else setHealth(null);
    }catch{ setEngine({online:false,registeredAt:null,host:null}); setHealth(null); }
    finally{ setChecking(false); }
  },[]);

  useEffect(()=>{ refreshEngine(); const t=setInterval(refreshEngine,15000); return()=>clearInterval(t); },[refreshEngine]);
  useEffect(()=>{ if(logRef.current) logRef.current.scrollTop=logRef.current.scrollHeight; },[logs]);
  useEffect(()=>()=>{ esRef.current?.close(); },[]);
  // apply a target handed over from another reverse-engineering tab
  useEffect(()=>{
    if(!prefill) return;
    if(prefill.target!==undefined) setTarget(prefill.target);
    if(prefill.targetType) setTargetType(prefill.targetType);
    if(prefill.instruction!==undefined) setInstruction(prefill.instruction);
    if(prefill.files) setFiles(prefill.files);
    setSrcFiles(prefill.sourceFiles||[]);
    setPendingAuto(!!prefill.autostart);
    onConsumePrefill?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[prefill]);
  // surface findings to the parent for the unified report
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(()=>{ onFindings?.(findings); },[findings]);

  function stream(id:string){
    esRef.current?.close();
    const es=new EventSource("/api/strix/scan/"+encodeURIComponent(id)+"/stream");
    esRef.current=es;
    es.onmessage=(ev)=>{
      let m:any; try{ m=JSON.parse(ev.data); }catch{ return; }
      if(m.type==="log") setLogs(p=>[...p.slice(-3000),m.line]);
      else if(m.type==="status"){ setStatus(m.status); }
      else if(m.type==="error"){ setLogs(p=>[...p,"[ERROR] "+(m.message||"")]); setStatus("failed"); }
      else if(m.type==="done"){ es.close(); fetchResult(id); }
    };
    es.onerror=()=>{ es.close(); };
  }

  async function fetchResult(id:string){
    try{
      const r=await fetch("/api/strix/scan/"+encodeURIComponent(id)).then(r=>r.json());
      if(r.status) setStatus(r.status);
      if(Array.isArray(r.findings)) setFindings(r.findings);
    }catch{}
  }

  async function startScan(){
    if(!target.trim()){ toast.error("أدخل الهدف (URL أو مستودع أو مسار)"); return; }
    setLogs([]); setFindings([]); setStatus("running"); setScanId(null);
    try{
      const body:any={target:target.trim(),model};
      if(instruction.trim()) body.instruction=instruction.trim();
      if(scanMode.trim()) body.scanMode=scanMode.trim();
      if(files.length) body.workspaceFiles=files.map(f=>({name:f.name,dataB64:f.dataB64}));
      if(srcFiles.length) body.sourceFiles=srcFiles;
      const r=await fetch("/api/strix/scan",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      const d=await r.json();
      if(!r.ok){ setStatus("failed"); toast.error(d.error||"فشل بدء الفحص"); setLogs([`[ERROR] ${d.error||r.status}`]); return; }
      setScanId(d.scanId); toast.success("بدأ الفحص"); stream(d.scanId);
    }catch{ setStatus("failed"); toast.error("المحرك غير متصل — شغّل محرك Strix على حاسوبك"); }
  }

  async function stopScan(){
    if(!scanId) return;
    try{ await fetch("/api/strix/scan/"+encodeURIComponent(scanId)+"/stop",{method:"POST"}); }catch{}
    esRef.current?.close(); setStatus("stopped"); toast.info("أُوقف الفحص");
  }

  const TARGET_TYPES=[
    {id:"url",label:"موقع ويب",icon:Globe,field:"رابط التطبيق",ph:"https://example.com",hint:"فحص ديناميكي حيّ لتطبيق ويب."},
    {id:"domain",label:"دومين",icon:Network,field:"اسم الدومين",ph:"example.com",hint:"استطلاع نطاق كامل."},
    {id:"ip",label:"IP",icon:Network,field:"عنوان IP",ph:"203.0.113.10",hint:"فحص مضيف على الشبكة."},
    {id:"path",label:"كود محلي",icon:FolderOpen,field:"مسار مجلد الكود على جهاز المحرّك",ph:"C:\\myapp  أو  /home/user/app",hint:"مراجعة أمنية لكود المصدر — اكتب المسار على الجهاز الذي يعمل عليه المحرّك (هذا ليس رفعاً)."},
    {id:"apispec",label:"مواصفات API",icon:FileJson,field:"رابط مواصفات OpenAPI/Swagger",ph:"https://api.example.com/openapi.json",hint:"أو ارفع ملف المواصفات أدناه، ثم اكتب اسمه هنا كهدف."},
  ] as const;
  const TT=TARGET_TYPES.find(t=>t.id===targetType)||TARGET_TYPES[0];
  const PRESETS=[
    {label:"استطلاع غير مدمّر",text:"Reconnaissance and vulnerability identification only. Do NOT exploit, and do NOT modify, create, or delete any data. Report findings without weaponizing them."},
    {label:"مصادقة و IDOR",text:"Focus on authentication, authorization, and IDOR vulnerabilities."},
    {label:"حقن (SQLi/XSS)",text:"Focus on injection vulnerabilities: SQL injection and XSS."},
    {label:"مراجعة كود شاملة",text:"Perform a thorough source-code security review covering the OWASP Top 10."},
  ];
  function onPickFiles(e:React.ChangeEvent<HTMLInputElement>){
    const list=Array.from(e.target.files||[]); e.target.value="";
    for(const file of list){
      if(file.size>180*1024*1024){ toast.error(`${file.name}: أكبر من الحد الأقصى 180MB (للتطبيقات الضخمة استخدم رفع "التحليل" حتى 500MB)`); continue; }
      const reader=new FileReader();
      reader.onload=()=>{ const s=String(reader.result||""); const b64=s.slice(s.indexOf(",")+1); setFiles(p=>[...p.filter(x=>x.name!==file.name),{name:file.name,dataB64:b64,size:file.size}]); };
      reader.readAsDataURL(file);
    }
  }

  const online=!!engine?.online;
  const ready=online&&health?.ok&&health?.docker;
  const running=status==="running";
  // Stage 4 — auto-start a scan handed over with autostart from the orchestrator,
  // once the engine is ready and the target is in place.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(()=>{ if(pendingAuto&&ready&&!running&&target.trim()){ setPendingAuto(false); startScan(); } },[pendingAuto,ready,running,target,srcFiles]);

  return(<div className="flex-1 flex flex-col gap-4 min-h-0 overflow-y-auto" dir="rtl">
    {/* Header + engine status */}
    <div className="flex items-center justify-between flex-wrap gap-3 p-4 rounded-xl bg-gradient-to-l from-orange-500/10 to-red-500/5 border border-orange-500/20">
      <div className="flex items-center gap-3">
        <div className="p-2 rounded-lg bg-orange-500/15 border border-orange-500/30"><Bug className="w-6 h-6 text-orange-400"/></div>
        <div>
          <div className="text-base font-bold flex items-center gap-2">Strix <span className="text-[10px] font-normal px-1.5 py-0.5 rounded bg-orange-500/15 text-orange-300 border border-orange-500/30">وكلاء اختراق ذاتيون</span></div>
          <div className="text-xs text-muted-foreground">اختبار اختراق مؤتمت يعمل على حاسوبك عبر Docker — نتائج حقيقية مُتحقَّق منها</div>
        </div>
      </div>
      <div className="flex items-center gap-2 text-xs">
        <span className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full border ${online?"bg-emerald-500/15 text-emerald-300 border-emerald-500/30":"bg-red-500/15 text-red-300 border-red-500/30"}`}>
          <Activity className="w-3.5 h-3.5"/>{online?"المحرك متصل":"المحرك غير متصل"}{engine?.host?` · ${engine.host}`:""}
        </span>
        <Button variant="outline" size="sm" onClick={refreshEngine} disabled={checking} className="h-7 gap-1 text-xs">
          {checking?<Loader2 className="w-3.5 h-3.5 animate-spin"/>:<Zap className="w-3.5 h-3.5"/>}تحديث
        </Button>
      </div>
    </div>

    {/* Health detail */}
    {online&&health&&<div className="grid grid-cols-2 md:grid-cols-4 gap-2">
      <div className={`p-2 rounded-lg border text-center ${health.docker?"bg-emerald-500/10 border-emerald-500/30":"bg-red-500/10 border-red-500/30"}`}><div className="text-[10px] text-muted-foreground">Docker</div><div className={`text-xs font-bold ${health.docker?"text-emerald-300":"text-red-300"}`}>{health.docker?"يعمل":"متوقف"}</div></div>
      <div className={`p-2 rounded-lg border text-center ${health.strix?"bg-emerald-500/10 border-emerald-500/30":"bg-red-500/10 border-red-500/30"}`}><div className="text-[10px] text-muted-foreground">Strix</div><div className={`text-xs font-bold ${health.strix?"text-emerald-300":"text-red-300"}`}>{health.strix||"مفقود"}</div></div>
      <div className={`p-2 rounded-lg border text-center ${health.omniroute?"bg-emerald-500/10 border-emerald-500/30":"bg-amber-500/10 border-amber-500/30"}`}><div className="text-[10px] text-muted-foreground">OmniRoute</div><div className={`text-xs font-bold ${health.omniroute?"text-emerald-300":"text-amber-300"}`}>{health.omniroute?"متصل":"غير متصل"}</div></div>
      <div className="p-2 rounded-lg border bg-muted/20 border-border/50 text-center"><div className="text-[10px] text-muted-foreground">النموذج</div><div className="text-xs font-bold text-foreground truncate" title={health.llm}>{health.llm||model}</div></div>
    </div>}

    {!online&&<div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0"/>
      <div>محرك Strix غير متصل. على حاسوبك: شغّل Docker Desktop و OmniRoute، ثم افتح <span className="font-mono bg-black/30 px-1 rounded">C:\STRIX_ENGINE\start-engine.bat</span>. سيسجّل المحرك نفسه تلقائياً هنا.</div>
    </div>}

    {/* Scan form */}
    <div className="p-4 rounded-xl bg-muted/10 border border-border/50 space-y-3">
      <div>
        <label className="text-xs font-semibold text-muted-foreground mb-1 block">نوع الهدف</label>
        <div className="flex flex-wrap gap-1.5">
          {TARGET_TYPES.map(t=>(
            <button key={t.id} type="button" disabled={running} onClick={()=>setTargetType(t.id)}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs border transition ${targetType===t.id?"bg-orange-500/20 border-orange-500/50 text-orange-200":"bg-background border-border/60 text-muted-foreground hover:border-orange-500/30"} disabled:opacity-50`}>
              <t.icon className="w-3.5 h-3.5"/>{t.label}
            </button>
          ))}
        </div>
      </div>
      <div>
        <label className="text-xs font-semibold text-muted-foreground mb-1 block">{TT.field}</label>
        <input value={target} onChange={e=>setTarget(e.target.value)} disabled={running} placeholder={TT.ph} dir="ltr"
          className="w-full px-3 py-2 rounded-lg bg-background border border-border/60 text-sm font-mono focus:border-orange-500/60 outline-none disabled:opacity-50"/>
        <div className="text-[10px] text-muted-foreground mt-1">{TT.hint}</div>
      </div>
      {srcFiles.length>0&&<div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-orange-500/10 border border-orange-500/30 text-xs">
        <FileCode2 className="w-4 h-4 text-orange-300 shrink-0"/>
        <span className="text-orange-200">حزمة كود مصدري جاهزة للمراجعة · {srcFiles.length} ملف</span>
        <button type="button" disabled={running} onClick={()=>setSrcFiles([])} className="mr-auto hover:text-red-400 disabled:opacity-50"><X className="w-3.5 h-3.5"/></button>
      </div>}
      <div>
        <label className="text-xs font-semibold text-muted-foreground mb-1 block">ملفات مساعدة (اختياري) — مواصفات API أو قائمة كلمات أو ملاحظات</label>
        <div className="flex items-center gap-2 flex-wrap">
          <label className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border cursor-pointer bg-background border-border/60 hover:border-orange-500/40 ${running?"opacity-50 pointer-events-none":""}`}>
            <Upload className="w-3.5 h-3.5"/>اختر ملفات
            <input type="file" multiple className="hidden" disabled={running} onChange={onPickFiles}/>
          </label>
          {files.length>0&&<span className="text-[10px] text-muted-foreground">{files.length} ملف · {(files.reduce((s,f)=>s+f.size,0)/1024).toFixed(0)} KB</span>}
        </div>
        {files.length>0&&<div className="mt-2 flex flex-wrap gap-1.5">
          {files.map((f,i)=>(<span key={i} className="flex items-center gap-1 px-2 py-0.5 rounded bg-muted/30 border border-border/50 text-[11px]">
            <FileText className="w-3 h-3 text-orange-300"/><span dir="ltr">{f.name}</span>
            <button type="button" disabled={running} onClick={()=>setFiles(p=>p.filter((_,j)=>j!==i))} className="hover:text-red-400 disabled:opacity-50"><X className="w-3 h-3"/></button>
          </span>))}
        </div>}
      </div>
      <div>
        <label className="text-xs font-semibold text-muted-foreground mb-1 block">تعليمات (اختياري)</label>
        <div className="flex flex-wrap gap-1.5 mb-1.5">
          {PRESETS.map(p=>(<button key={p.label} type="button" disabled={running} onClick={()=>setInstruction(p.text)}
            className="px-2 py-0.5 rounded-full text-[11px] border bg-background border-border/60 text-muted-foreground hover:border-orange-500/40 hover:text-orange-200 disabled:opacity-50">{p.label}</button>))}
        </div>
        <textarea value={instruction} onChange={e=>setInstruction(e.target.value)} disabled={running} rows={2} placeholder="مثال: ركّز على ثغرات المصادقة و IDOR فقط"
          className="w-full px-3 py-2 rounded-lg bg-background border border-border/60 text-sm focus:border-orange-500/60 outline-none resize-y disabled:opacity-50"/>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <label className="text-xs font-semibold text-muted-foreground mb-1 block">النموذج (عبر OmniRoute)</label>
          <input value={model} onChange={e=>setModel(e.target.value)} disabled={running} dir="ltr"
            className="w-full px-3 py-2 rounded-lg bg-background border border-border/60 text-sm font-mono focus:border-orange-500/60 outline-none disabled:opacity-50"/>
        </div>
        <div>
          <label className="text-xs font-semibold text-muted-foreground mb-1 block">عمق الفحص</label>
          <select value={scanMode} onChange={e=>setScanMode(e.target.value)} disabled={running} dir="ltr"
            className="w-full px-3 py-2 rounded-lg bg-background border border-border/60 text-sm focus:border-orange-500/60 outline-none disabled:opacity-50">
            <option value="">افتراضي</option>
            <option value="quick">quick — سريع</option>
            <option value="standard">standard — قياسي</option>
            <option value="deep">deep — عميق</option>
          </select>
        </div>
      </div>
      <div className="flex items-center gap-2 pt-1">
        {!running?
          <Button onClick={startScan} disabled={!ready} className="gap-2 bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-500 hover:to-red-500">
            <Bug className="w-4 h-4"/>ابدأ فحص Strix
          </Button>
          :<Button onClick={stopScan} variant="destructive" className="gap-2"><X className="w-4 h-4"/>إيقاف</Button>}
        {status!=="idle"&&<span className={`text-xs px-2.5 py-1 rounded-full border ${running?"bg-sky-500/15 text-sky-300 border-sky-500/30":status==="done"?"bg-emerald-500/15 text-emerald-300 border-emerald-500/30":status==="failed"?"bg-red-500/15 text-red-300 border-red-500/30":"bg-muted/30 text-muted-foreground border-border/50"}`}>
          {running&&<Loader2 className="w-3 h-3 animate-spin inline ml-1"/>}
          {running?"قيد التنفيذ":status==="done"?"اكتمل":status==="failed"?"فشل":status==="stopped"?"متوقف":status}
        </span>}
        {!ready&&online&&<span className="text-[11px] text-amber-300">شغّل Docker أولاً</span>}
      </div>
    </div>

    {/* Live terminal */}
    {logs.length>0&&<div className="rounded-xl border border-border/50 overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 bg-black/40 border-b border-border/50 text-xs font-semibold"><Terminal className="w-3.5 h-3.5 text-orange-400"/>السجل الحي</div>
      <div ref={logRef} className="max-h-72 overflow-y-auto bg-black/60 p-3 font-mono text-[11px] leading-relaxed text-emerald-200/90 space-y-0.5" dir="ltr">
        {logs.map((l,i)=><div key={i} className="whitespace-pre-wrap break-all">{l}</div>)}
      </div>
    </div>}

    {/* Findings */}
    {findings.length>0&&<div className="rounded-xl border border-border/50 overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 bg-muted/20 border-b border-border/50 text-xs font-semibold"><Shield className="w-3.5 h-3.5 text-red-400"/>الثغرات المكتشفة ({findings.length})</div>
      <div className="divide-y divide-border/30">
        {findings.map((f,i)=><div key={i} className="p-3 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-[10px] px-2 py-0.5 rounded-full border ${sevColor(f.severity)}`}>{f.severity||"info"}</span>
            <span className="text-sm font-semibold">{f.title||f.name||"ثغرة"}</span>
          </div>
          {(f.description||f.detail)&&<div className="text-xs text-muted-foreground whitespace-pre-wrap">{f.description||f.detail}</div>}
        </div>)}
      </div>
    </div>}

    {status==="done"&&findings.length===0&&<div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-200 flex items-center gap-2"><CheckCircle2 className="w-4 h-4"/>اكتمل الفحص — لم تُكتشف ثغرات مُتحقَّق منها.</div>}

    <div className="text-center text-[10px] text-muted-foreground border-t border-border/30 pt-3 mt-auto">⚠️ للاستخدام الأخلاقي المرخّص فقط — اختبار الاختراق ضمن بيئة لديك إذن صريح لاختبارها</div>
  </div>);
}
