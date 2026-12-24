import express from "express";
import archiver from "archiver";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
app.use(express.json({ limit: "256kb" }));
const PORT = process.env.PORT || 8080;
const MAX_URLS = 50;
const MAX_BYTES = 200 * 1024 * 1024;
const allowedHosts = new Set(["tiktok.com","www.tiktok.com","m.tiktok.com","vm.tiktok.com","vt.tiktok.com"]);

function validTikTokUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && [...allowedHosts].some(h => u.hostname === h || u.hostname.endsWith("." + h));
  } catch { return false; }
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
        resolve();
      } catch { reject(new Error("ไฟล์วิดีโอเสียหายหรือรูปแบบไม่ถูกต้อง")); }
    });
  });
}

function runYtDlp(url, output) {
  return new Promise((resolve, reject) => {
    const args = ["--verbose","--no-playlist","--no-part","--max-filesize",String(MAX_BYTES),"--user-agent","Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36","--js-runtimes","node","--match-filter","hasvid","-f","best[ext=mp4]/bestvideo+bestaudio/best","--merge-output-format","mp4","--recode-video","mp4","--postprocessor-args","VideoConvertor:-movflags +faststart","-o",output,url];
    const child = spawn("yt-dlp", args, { stdio:["ignore","ignore","pipe"] });
    let err = "";
    child.stderr.on("data", d => { err += d.toString(); if (err.length > 6000) err = err.slice(-6000); });
    child.on("error", reject);
    child.on("close", code => { if (code === 0) resolve(); else { console.error("yt-dlp failed:", err); reject(new Error((err || "ดาวน์โหลดไม่สำเร็จ").slice(-1800))); } });
  });
}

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
      await runYtDlp(urls[i], output);
      const found = (await readdir(dir)).filter(f => f.startsWith(prefix + ".") && !f.endsWith(".part"));
      const mp4 = found.find(f => f.toLowerCase().endsWith(".mp4"));
      if (!mp4) throw new Error("ระบบแปลงวิดีโอลำดับ " + (i+1) + " เป็น MP4 ไม่สำเร็จ");
      const fullPath = path.join(dir,mp4);
      const info = await stat(fullPath);
      if (info.size < 1024) throw new Error("ไฟล์ลำดับ " + (i+1) + " มีขนาดเล็กผิดปกติหรือดาวน์โหลดไม่ครบ");
      if (info.size > MAX_BYTES) throw new Error("ไฟล์ลำดับ " + (i+1) + " มีขนาดเกินกำหนด");
      await verifyMp4(fullPath);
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
