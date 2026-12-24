import express from "express";
import archiver from "archiver";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { fileURLToPath } from "node:url";

const app = express();
app.use(express.json({ limit: "256kb" }));
app.use((req, res, next) => {
  const origin = req.headers.origin || "";
  if (origin.startsWith("chrome-extension://")) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const PORT = process.env.PORT || 8080;
const MAX_URLS = 50;
const MAX_BYTES = 200 * 1024 * 1024;
const DOWNLOAD_TTL_MS = 30 * 60 * 1000;
const readyDownloads = new Map();
const allowedHosts = new Set(["tiktok.com","www.tiktok.com","m.tiktok.com","vm.tiktok.com","vt.tiktok.com"]);

function validTikTokUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && [...allowedHosts].some(h => u.hostname === h || u.hostname.endsWith("." + h));
  } catch { return false; }
}

async function downloadViaTikwm(url, dir, prefix) {
  const form = new URLSearchParams({ url, hd: "1" });
  const response = await fetch("https://www.tikwm.com/api/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "Mozilla/5.0" },
    body: form,
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error("TikWM ตอบกลับ HTTP " + response.status);
  const payload = await response.json();
  if (payload.code !== 0 || !payload.data) throw new Error("TikWM ไม่สามารถดึงวิดีโอนี้ได้: " + (payload.msg || "ไม่พบข้อมูล"));
  if (Array.isArray(payload.data.images) && payload.data.images.length) throw new Error("ลิงก์นี้เป็นโพสต์รูปภาพ ไม่ใช่วิดีโอ");
  const mediaUrl = payload.data.hdplay || payload.data.play;
  if (typeof mediaUrl !== "string" || !mediaUrl.startsWith("https://")) throw new Error("TikWM ไม่ได้ส่งลิงก์วิดีโอที่ปลอดภัยกลับมา");
  const media = await fetch(mediaUrl, { headers: { "user-agent": "Mozilla/5.0", "referer": "https://www.tikwm.com/" }, signal: AbortSignal.timeout(60000) });
  if (!media.ok) throw new Error("ดาวน์โหลดจาก CDN ไม่สำเร็จ HTTP " + media.status);
  const bytes = Buffer.from(await media.arrayBuffer());
  if (bytes.length < 1024 || bytes.length > MAX_BYTES) throw new Error("ไฟล์จาก TikWM มีขนาดไม่ถูกต้องหรือเกิน 200 MB");
  const output = path.join(dir, prefix + ".tikwm.mp4");
  await writeFile(output, bytes);
  await verifyMp4(output);
  return output;
}

function verifyMp4(file) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffprobe", ["-v","error","-show_entries","format=format_name","-show_entries","stream=codec_type","-of","json",file], { stdio:["ignore","pipe","pipe"] });
    let out = "", err = "";
    child.stdout.on("data", d => out += d.toString());
    child.stderr.on("data", d => err += d.toString());
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error("ตรวจสอบไฟล์วิดีโอไม่ได้: " + (err || "ffprobe error")));
      try {
        const data = JSON.parse(out);
        const formats = (data.format?.format_name || "").split(",");
        const hasVideo = (data.streams || []).some(s => s.codec_type === "video");
        if (!formats.includes("mp4") || !hasVideo) return reject(new Error("ตรวจไฟล์ไม่ผ่าน (container: " + (data.format?.format_name || "unknown") + ", video stream: " + hasVideo + ") ไฟล์ที่ได้จึงไม่ใช่วิดีโอ MP4 ที่สมบูรณ์"));
        if (!formats.includes("mp4") || !hasVideo) return reject(new Error("ตรวจไฟล์ไม่ผ่าน (container: " + (data.format?.format_name || "unknown") + ", video stream: " + hasVideo + ")"));
        const decode = spawn("ffmpeg", ["-v","error","-i",file,"-f","null","-"], { stdio:["ignore","ignore","pipe"] });
        let decodeErr = "";
        decode.stderr.on("data", d => { decodeErr += d.toString(); if (decodeErr.length > 1500) decodeErr = decodeErr.slice(-1500); });
        decode.on("error", reject);
        decode.on("close", code => code === 0 ? resolve() : reject(new Error("วิดีโอถอดรหัสไม่ผ่าน อาจดาวน์โหลดไม่ครบหรือไฟล์เสียหาย: " + decodeErr)));
      } catch { reject(new Error("ไฟล์วิดีโอเสียหายหรือรูปแบบไม่ถูกต้อง")); }
    });
  });
}

async function runYtDlp(url, output) {
  const selectors = ["bv*+ba/b", "best", "best[ext=mp4]", "worst"];
  const failures = [];
  for (let i = 0; i < selectors.length; i++) {
    const attemptOutput = output.replace("%(ext)s", "try" + (i + 1) + ".%(ext)s");
    const args = [
      "--no-playlist", "--no-warnings", "--no-progress",
      "--retries", "3", "--fragment-retries", "3", "--extractor-retries", "3",
      "--socket-timeout", "25", "--max-filesize", String(MAX_BYTES),
      "--js-runtimes", "node",
      "-f", selectors[i], "--merge-output-format", "mp4", "--recode-video", "mp4",
      "--force-overwrites", "-o", attemptOutput, url
    ];
    const result = await new Promise(resolve => {
      const child = spawn("yt-dlp", args, { stdio:["ignore","ignore","pipe"] });
      let err = "";
      child.stderr.on("data", d => { err += d.toString(); if (err.length > 6000) err = err.slice(-6000); });
      child.on("error", e => resolve({ code: -1, error: e.message }));
      child.on("close", code => resolve({ code, error: err }));
    });
    if (result.code === 0) {
      const expectedPrefix = path.basename(attemptOutput).split("%")[0];
      const candidates = (await readdir(path.dirname(output)))
        .filter(name => name.startsWith(expectedPrefix) && name.toLowerCase().endsWith(".mp4"));
      for (const name of candidates) {
        const fullPath = path.join(path.dirname(output), name);
        try {
          const info = await stat(fullPath);
          if (info.size >= 1024 && info.size <= MAX_BYTES) {
            await verifyMp4(fullPath);
            return fullPath;
          }
          failures.push("ไฟล์ที่ดาวน์โหลดมีขนาดไม่ถูกต้อง");
        } catch (e) { failures.push(e.message); }
      }
      failures.push("yt-dlp จบการทำงานแต่ไม่พบไฟล์ MP4 ที่ตรวจสอบผ่าน");
    } else {
      failures.push((result.error || result.message || "ดาวน์โหลดไม่สำเร็จ").slice(-1200));
    }
  }
  const diagnostic = await new Promise(resolve => {
    const child = spawn("yt-dlp", ["--no-warnings","--no-playlist","--list-formats",url], { stdio:["ignore","pipe","pipe"] });
    let out = "";
    child.stdout.on("data", d => { out += d.toString(); if (out.length > 3500) out = out.slice(-3500); });
    child.stderr.on("data", d => { out += d.toString(); if (out.length > 3500) out = out.slice(-3500); });
    child.on("error", () => resolve("ไม่สามารถอ่านรายการฟอร์แมตได้"));
    child.on("close", () => resolve(out.trim() || "TikTok ไม่ส่งรายการฟอร์แมตกลับมา"));
  });
  console.error("All yt-dlp attempts failed:", failures, "Available formats:", diagnostic);
  const formatLines = diagnostic.split(/\\r?\\n/).map(line => line.trim()).filter(Boolean);
  const hasVideoFormat = formatLines.some(line => /\\b(?:mp4|webm|mov)\\b/i.test(line) && /\\b(?:avc|h264|h265|hevc|vp9|vp09|av01|none)\\b/i.test(line) && !/audio only/i.test(line));
  const audioOnly = /audio only/i.test(diagnostic) && !hasVideoFormat;
  if (audioOnly) {
    try {
      console.warn("yt-dlp returned audio only; trying TikWM fallback");
      return await downloadViaTikwm(url, path.dirname(output), path.basename(output).split(".")[0]);
    } catch (fallbackError) {
      console.error("TikWM fallback failed:", fallbackError);
      throw new Error("TikTok ไม่ส่งสตรีมวิดีโอให้ yt-dlp และบริการสำรองก็ดึงไม่ได้: " + fallbackError.message + "\\nโปรดลองลิงก์วิดีโอสาธารณะอื่น");
    }
  }
  const last = failures[failures.length - 1] || "ไม่ทราบสาเหตุ";
  throw new Error("ดาวน์โหลดวิดีโอจาก TikTok ไม่สำเร็จ: " + last.slice(-700) + "\\nข้อมูลฟอร์แมตที่ระบบได้รับ: " + diagnostic.slice(-1200));
}


function jsonRpc(res, id, result) {
  res.status(200).type("application/json").send({ jsonrpc: "2.0", id: id ?? null, result });
}
function jsonRpcError(res, id, code, message) {
  res.status(200).type("application/json").send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}
const mcpTools = [{
  name: "download_tiktok_videos",
  description: "ดาวน์โหลดวิดีโอ TikTok สาธารณะ 1–50 ลิงก์ ตรวจสอบว่าเป็น MP4 ที่มีวิดีโอและถอดรหัสได้ แล้วรวมเป็น ZIP ตั้งชื่อไฟล์ 01.mp4, 02.mp4 ตามลำดับลิงก์",
  inputSchema: {
    type: "object",
    properties: { urls: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", format: "uri", description: "ลิงก์วิดีโอ TikTok แบบ HTTPS" } } },
    required: ["urls"],
    additionalProperties: false
  }
}];

async function createZipForMcp(urls) {
  const dir = await mkdtemp(path.join(tmpdir(), "tiktok-mcp-"));
  try {
    const files = [];
    for (let i = 0; i < urls.length; i++) {
      const prefix = String(i + 1).padStart(2, "0");
      const output = path.join(dir, prefix + ".%(ext)s");
      const fullPath = await runYtDlp(urls[i], output);
      files.push({ name: prefix + ".mp4", path: fullPath });
    }
    const zipPath = path.join(dir, "tiktok-videos.zip");
    await new Promise((resolve, reject) => {
      const output = createWriteStream(zipPath);
      const archive = archiver("zip", { zlib: { level: 5 } });
      output.on("close", resolve);
      output.on("error", reject);
      archive.on("error", reject);
      archive.pipe(output);
      for (const file of files) archive.file(file.path, { name: file.name });
      archive.finalize().catch(reject);
    });
    const token = randomBytes(24).toString("hex");
    readyDownloads.set(token, { zipPath, dir, expiresAt: Date.now() + DOWNLOAD_TTL_MS });
    return { token, count: files.length };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

app.get("/mcp", (_req, res) => {
  res.setHeader("Allow", "POST, OPTIONS");
  res.status(405).type("application/json").send({ error: "MCP Streamable HTTP endpoint accepts POST requests only." });
});

app.post("/mcp", async (req, res) => {
  const body = req.body;
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonRpcError(res, body?.id, -32600, "Invalid JSON-RPC request");
  }
  const { method, id, params = {} } = body;
  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return res.status(202).end();
  }
  if (method === "initialize") {
    return jsonRpc(res, id, {
      protocolVersion: params.protocolVersion || "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "tiktok-mp4-downloader", version: "1.0.0" },
      instructions: "รับลิงก์ TikTok สาธารณะ 1–50 ลิงก์ เรียก download_tiktok_videos แล้วส่งลิงก์ ZIP ให้ผู้ใช้"
    });
  }
  if (method === "ping") return jsonRpc(res, id, {});
  if (method === "tools/list") return jsonRpc(res, id, { tools: mcpTools });
  if (method === "tools/call") {
    if (params.name !== "download_tiktok_videos") return jsonRpcError(res, id, -32602, "Unknown tool");
    const urls = params.arguments?.urls;
    if (!Array.isArray(urls) || urls.length < 1 || urls.length > MAX_URLS || !urls.every(u => typeof u === "string" && validTikTokUrl(u))) {
      return jsonRpc(res, id, { content: [{ type: "text", text: "กรุณาส่งลิงก์ TikTok สาธารณะ HTTPS จำนวน 1–50 ลิงก์" }], isError: true });
    }
    try {
      const { token, count } = await createZipForMcp(urls);
      const downloadUrl = `https://${req.get("host")}/api/download/${token}`;
      return jsonRpc(res, id, { content: [{ type: "text", text: JSON.stringify({ success: true, count, filename: "tiktok-videos.zip", download_url: downloadUrl, expires_in_minutes: 30, files: urls.map((_, i) => String(i + 1).padStart(2, "0") + ".mp4") }) }] });
    } catch (error) {
      return jsonRpc(res, id, { content: [{ type: "text", text: "ดาวน์โหลดไม่สำเร็จ: " + (error.message || "unknown error") }], isError: true });
    }
  }
  return jsonRpcError(res, id, -32601, "Method not found");
});

app.get("/api/download/:token", async (req, res) => {
  const item = readyDownloads.get(req.params.token);
  if (!item || item.expiresAt < Date.now()) {
    if (item) { readyDownloads.delete(req.params.token); await rm(item.dir, { recursive: true, force: true }).catch(() => {}); }
    return res.status(404).json({ error: "ลิงก์ดาวน์โหลดหมดอายุหรือไม่ถูกต้อง" });
  }
  readyDownloads.delete(req.params.token);
  res.download(item.zipPath, "tiktok-videos.zip", async () => {
    await rm(item.dir, { recursive: true, force: true }).catch(() => {});
  });
});

setInterval(async () => {
  for (const [token, item] of readyDownloads) {
    if (item.expiresAt < Date.now()) {
      readyDownloads.delete(token);
      await rm(item.dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}, 60_000).unref();

app.get("/health", (_req,res) => res.json({ ok:true, service:"TikTok MP4 Downloader" }));

app.post("/api/download", async (req,res) => {
  const urls = req.body?.urls;
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > MAX_URLS || !urls.every(u => typeof u === "string" && validTikTokUrl(u))) {
    return res.status(400).json({ error:"ส่ง urls เป็นลิงก์ TikTok สาธารณะ 1–50 ลิงก์" });
  }

  const dir = await mkdtemp(path.join(tmpdir(),"tiktok-dl-"));
  const files = [];
  try {
    for (let i=0; i<urls.length; i++) {
      const prefix = String(i+1).padStart(2,"0");
      const output = path.join(dir, prefix + ".%(ext)s");
      const fullPath = await runYtDlp(urls[i], output);
      files.push({ name: prefix + ".mp4", path:fullPath });
    }
    res.setHeader("Content-Type","application/zip");
    res.setHeader("Content-Disposition",'attachment; filename="tiktok-videos.zip"');
    const zip = archiver("zip",{ zlib:{ level:5 } });
    zip.on("error", err => res.destroy(err));
    res.on("close", () => rm(dir,{recursive:true,force:true}).catch(()=>{}));
    zip.pipe(res);
    for (const f of files) zip.file(f.path,{name:f.name});
    await zip.finalize();
  } catch (err) {
    await rm(dir,{recursive:true,force:true}).catch(()=>{});
    if (!res.headersSent) res.status(422).json({ error: err.message || "ดาวน์โหลดไม่สำเร็จ" });
    else res.destroy(err);
  }
});


app.get("/privacy", (_req,res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.type("html").send(`<!doctype html>
<html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="index,follow"><title>นโยบายความเป็นส่วนตัว | TikTok MP4 Downloader</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f5f6fa;color:#202638;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;line-height:1.75;padding:28px 16px}.wrap{max-width:820px;margin:0 auto;background:#fff;border:1px solid #e5e8ef;border-radius:18px;padding:clamp(22px,5vw,48px);box-shadow:0 10px 32px #18213a0d}h1{font-size:clamp(25px,4vw,34px);line-height:1.3;margin:0 0 8px}h2{font-size:19px;margin:28px 0 8px}p,li{color:#465064}.date{color:#7a8495;font-size:14px;margin-bottom:26px}.brand{font-weight:700;color:#4d55c7}a{color:#4d55c7}footer{border-top:1px solid #edf0f4;margin-top:32px;padding-top:18px;color:#7a8495;font-size:13px}
</style></head><body><main class="wrap">
<div class="brand">TikTok MP4 Downloader</div><h1>นโยบายความเป็นส่วนตัว</h1><div class="date">ปรับปรุงล่าสุด: 24 ธันวาคม 2569</div>
<p>นโยบายนี้อธิบายวิธีที่บริการ TikTok MP4 Downloader ("บริการ") ประมวลผลข้อมูลเมื่อคุณส่งลิงก์วิดีโอ TikTok สาธารณะเพื่อดาวน์โหลดและรวมไฟล์เป็น MP4 หรือ ZIP</p>
<h2>1. ข้อมูลที่ประมวลผล</h2><p>บริการประมวลผล URL ของวิดีโอ TikTok ที่คุณส่งมา และข้อมูลทางเทคนิคที่จำเป็นต่อการรับคำขอ ให้บริการ รักษาความปลอดภัย และตรวจสอบข้อผิดพลาด เราไม่ขอรหัสผ่านบัญชี TikTok จากผู้ใช้</p>
<h2>2. วัตถุประสงค์การใช้ข้อมูล</h2><ul><li>รับและประมวลผลคำขอดาวน์โหลดวิดีโอที่ผู้ใช้ส่งมา</li><li>ตรวจสอบไฟล์วิดีโอและจัดทำไฟล์ ZIP ตามคำขอ</li><li>ดูแลความเสถียร ความปลอดภัย และแก้ไขปัญหาการให้บริการ</li></ul>
<h2>3. ผู้ให้บริการภายนอก</h2><p>เพื่อให้บริการดาวน์โหลด ระบบอาจส่ง URL ที่ผู้ใช้ระบุไปยังผู้ให้บริการประมวลผลวิดีโอภายนอก เช่น TikWM และใช้ Railway เป็นโครงสร้างพื้นฐานสำหรับโฮสต์เซิร์ฟเวอร์ ผู้ให้บริการเหล่านี้อาจประมวลผลข้อมูลตามข้อกำหนดและนโยบายความเป็นส่วนตัวของตนเอง</p>
<h2>4. การเก็บรักษาและลบข้อมูล</h2><p>ไฟล์วิดีโอและไฟล์ ZIP ถูกจัดเก็บชั่วคราวเท่าที่จำเป็นต่อการประมวลผลและส่งมอบไฟล์ สำหรับลิงก์ดาวน์โหลด ZIP ที่สร้างผ่านการเชื่อมต่อ MCP ลิงก์มีอายุไม่เกิน 30 นาที และระบบจะลบไฟล์ชั่วคราวเมื่อดาวน์โหลดเสร็จหรือหมดอายุ ส่วนคำขอผ่านหน้าเว็บ ระบบจะลบไฟล์ชั่วคราวหลังการส่งไฟล์สิ้นสุดลง</p>
<h2>5. การเปิดเผยข้อมูล</h2><p>เราไม่ขายข้อมูลส่วนบุคคลให้บุคคลอื่น ข้อมูลอาจถูกส่งให้ผู้ให้บริการที่จำเป็นต่อการทำงานของบริการตามที่ระบุในข้อ 3 หรือเมื่อกฎหมายกำหนด</p>
<h2>6. ความปลอดภัย</h2><p>เราดำเนินมาตรการที่เหมาะสมเพื่อป้องกันการเข้าถึงหรือเปิดเผยข้อมูลโดยไม่ได้รับอนุญาต อย่างไรก็ตาม การส่งข้อมูลผ่านอินเทอร์เน็ตไม่สามารถรับประกันความปลอดภัยได้อย่างสมบูรณ์</p>
<h2>7. สิทธิและการติดต่อ</h2><p>คุณสามารถหยุดใช้บริการได้ทุกเมื่อ หากมีคำถามหรือคำร้องเกี่ยวกับความเป็นส่วนตัว สามารถติดต่อผู้ให้บริการตามที่อยู่ด้านล่าง</p>
<p><strong>ผู้ให้บริการ: บริษัท บีซัคเซสเวย์ จำกัด</strong><br>ที่อยู่: ถ.บางพลี-ตำหรุ ต.บางพลีใหญ่ อ.บางพลี จ.สมุทรปราการ ประเทศไทย</p>
<h2>8. การเปลี่ยนแปลงนโยบาย</h2><p>เราอาจปรับปรุงนโยบายนี้เมื่อมีการเปลี่ยนแปลงบริการ โดยจะแสดงฉบับล่าสุดบนหน้านี้</p>
<footer>© บริษัท บีซัคเซสเวย์ จำกัด · TikTok MP4 Downloader</footer>
</main></body></html>`);
});

app.get("/", (_req,res) => {
  res.type("html").send(`<!doctype html>
<html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TikTok MP4 Downloader</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f6fb;color:#172033;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;min-height:100vh;display:grid;place-items:center;padding:22px}.panel{width:min(680px,100%);background:#fff;border:1px solid #e4e8f0;border-radius:20px;padding:28px;box-shadow:0 12px 40px #17203312}h1{font-size:26px;margin:0 0 8px}.sub{color:#687386;margin:0 0 22px;line-height:1.6}label{display:block;font-weight:650;margin-bottom:9px}textarea{width:100%;min-height:190px;border:1px solid #cfd6e2;border-radius:12px;padding:14px;font:15px/1.6 inherit;resize:vertical;outline:none}textarea:focus{border-color:#465ee8;box-shadow:0 0 0 3px #465ee81a}.hint{font-size:13px;color:#737e90;margin:8px 0 18px}button{width:100%;border:0;border-radius:12px;padding:15px;background:#172033;color:white;font-size:16px;font-weight:700;cursor:pointer}button:disabled{opacity:.55;cursor:wait}#status{margin-top:16px;white-space:pre-wrap;line-height:1.6;font-size:14px}.note{border-top:1px solid #edf0f5;margin-top:22px;padding-top:16px;color:#7a8495;font-size:12px;line-height:1.6}@media(max-width:480px){.panel{padding:20px}h1{font-size:22px}}
</style></head><body><main class="panel"><h1>ดาวน์โหลดวิดีโอ TikTok เป็น MP4</h1><p class="sub">วางลิงก์ TikTok สาธารณะได้สูงสุด 50 ลิงก์ โดยใส่ลิงก์ละ 1 บรรทัด ระบบจะรวมไฟล์เป็น ZIP ให้ดาวน์โหลด</p>
<form id="form"><label for="urls">ลิงก์ TikTok</label><textarea id="urls" placeholder="https://vt.tiktok.com/xxxxxxxx/&#10;https://www.tiktok.com/@user/video/123456789" required></textarea><p class="hint">รองรับลิงก์ vt.tiktok.com, vm.tiktok.com และ tiktok.com</p><button id="submit" type="submit">ดาวน์โหลด MP4 รวม ZIP</button></form><div id="status" role="status" aria-live="polite"></div>
<div class="note">ใช้กับวิดีโอสาธารณะที่คุณมีสิทธิ์ดาวน์โหลดและนำไปใช้งานเท่านั้น ไม่รองรับวิดีโอส่วนตัวหรือเนื้อหาที่ต้องเข้าสู่ระบบ</div></main>
<script>
const form=document.getElementById('form'), input=document.getElementById('urls'), button=document.getElementById('submit'), status=document.getElementById('status');
form.addEventListener('submit',async e=>{e.preventDefault();const urls=input.value.split(/\\r?\\n/).map(x=>x.trim()).filter(Boolean);if(!urls.length){status.textContent='กรุณาวางลิงก์ TikTok ก่อน';return}if(urls.length>50){status.textContent='ใส่ได้สูงสุด 50 ลิงก์ต่อครั้ง';return}button.disabled=true;status.textContent='กำลังดาวน์โหลดและรวมไฟล์ กรุณารอสักครู่…';try{const response=await fetch('/api/download',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({urls})});if(!response.ok){let message='ดาวน์โหลดไม่สำเร็จ';try{message=(await response.json()).error||message}catch{}throw new Error(message)}const blob=await response.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='tiktok-videos.zip';document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);status.textContent='เสร็จแล้ว! เริ่มดาวน์โหลดไฟล์ tiktok-videos.zip';}catch(err){status.textContent='เกิดข้อผิดพลาด: '+err.message+'\\nตรวจสอบว่าลิงก์เป็นวิดีโอสาธารณะ แล้วลองอีกครั้ง'}finally{button.disabled=false}});
</script></body></html>`);
});

app.listen(PORT,"0.0.0.0",() => console.log("Listening on " + PORT));
