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
const MAX_URLS = 10;
const MAX_BYTES = 200 * 1024 * 1024;
const allowedHosts = new Set(["tiktok.com","www.tiktok.com","m.tiktok.com","vm.tiktok.com","vt.tiktok.com"]);

function validTikTokUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && [...allowedHosts].some(h => u.hostname === h || u.hostname.endsWith("." + h));
  } catch { return false; }
}

function runYtDlp(url, output) {
  return new Promise((resolve, reject) => {
    const args = ["--no-warnings","--no-playlist","--max-filesize",String(MAX_BYTES),"-f","bv*+ba/b","--merge-output-format","mp4","-o",output,url];
    const child = spawn("yt-dlp", args, { stdio:["ignore","ignore","pipe"] });
    let err = "";
    child.stderr.on("data", d => { err += d.toString(); if (err.length > 6000) err = err.slice(-6000); });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(err || "ดาวน์โหลดไม่สำเร็จ")));
  });
}

app.get("/health", (_req,res) => res.json({ ok:true, service:"TikTok MP4 Downloader" }));

app.post("/api/download", async (req,res) => {
  const urls = req.body?.urls;
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > MAX_URLS || !urls.every(u => typeof u === "string" && validTikTokUrl(u))) {
    return res.status(400).json({ error:"ส่ง urls เป็นลิงก์ TikTok สาธารณะ 1–10 ลิงก์" });
  }

  const dir = await mkdtemp(path.join(tmpdir(),"tiktok-dl-"));
  const files = [];
  try {
    for (let i=0; i<urls.length; i++) {
      const prefix = String(i+1).padStart(2,"0");
      const output = path.join(dir, prefix + ".%(ext)s");
      await runYtDlp(urls[i], output);
      const found = (await readdir(dir)).filter(f => f.startsWith(prefix + ".") && !f.endsWith(".part"));
      const mp4 = found.find(f => f.toLowerCase().endsWith(".mp4")) || found[0];
      if (!mp4) throw new Error("ไม่พบไฟล์วิดีโอจากลิงก์ลำดับ " + (i+1));
      const info = await stat(path.join(dir,mp4));
      if (info.size > MAX_BYTES) throw new Error("ไฟล์ลำดับ " + (i+1) + " มีขนาดเกินกำหนด");
      files.push({ name: prefix + ".mp4", path:path.join(dir,mp4) });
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

app.listen(PORT,"0.0.0.0",() => console.log("Listening on " + PORT));
