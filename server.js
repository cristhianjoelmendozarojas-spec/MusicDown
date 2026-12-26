import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
// Contrasena de acceso. Obligatoria en Render porque la URL es publica.
const APP_PASSWORD = process.env.APP_PASSWORD || "";
if (process.env.RENDER && !APP_PASSWORD) {
  console.error("Define la variable APP_PASSWORD en Render antes de iniciar.");
  process.exit(1);
}
// Solo este equipo por defecto. HOST=0.0.0.0 expone la app a la red local (sin autenticacion).
const HOST = process.env.HOST || "127.0.0.1";
// En GitHub Codespaces se accede por un dominio propio de este codespace
const CODESPACE_HOST = process.env.CODESPACE_NAME
  ? `${process.env.CODESPACE_NAME}-${PORT}.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}`
  : null;
const PUBLIC_DIR = path.join(__dirname, "public");
const BIN_DIR = path.join(__dirname, "bin");

function findFfmpegFromImageio() {
  // Try to locate ffmpeg bundled by imageio-ffmpeg (pip package)
  const candidates = [];
  const py = process.env.PYTHON || "python";
  // Common locations
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const globs = [
    path.join(home, "AppData", "Local", "Programs", "Python"),
  ];
  for (const base of globs) {
    try {
      if (!fs.existsSync(base)) continue;
      for (const ver of fs.readdirSync(base)) {
        const binDir = path.join(base, ver, "Lib", "site-packages", "imageio_ffmpeg", "binaries");
        if (fs.existsSync(binDir)) {
          for (const f of fs.readdirSync(binDir)) {
            if (/^ffmpeg.*\.exe$/i.test(f)) candidates.push(path.join(binDir, f));
          }
        }
      }
    } catch {}
  }
  // Also check current python's site-packages via a quick probe is skipped (sync); rely on common path
  return candidates[0] || null;
}

function resolveYtDlp() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  const local = path.join(BIN_DIR, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  if (fs.existsSync(local)) return local;
  // common python scripts location
  const home = process.env.USERPROFILE || "";
  const pyScripts = path.join(home, "AppData", "Local", "Programs", "Python");
  try {
    if (fs.existsSync(pyScripts)) {
      for (const ver of fs.readdirSync(pyScripts)) {
        const p = path.join(pyScripts, ver, "Scripts", "yt-dlp.exe");
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {}
  return "yt-dlp";
}

function resolveFfmpeg() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  const local = path.join(BIN_DIR, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  if (fs.existsSync(local)) return local;
  const fromImageio = findFfmpegFromImageio();
  if (fromImageio) return fromImageio;
  return "ffmpeg"; // hope it's on PATH
}

const YTDLP = resolveYtDlp();
const FFMPEG = resolveFfmpeg();
const FORCE_IPV6 = process.env.FORCE_IPV6 === "1" || process.env.FORCE_IPV6 === "true";

// Calidad/velocidad de MP3: 128K por defecto (mas rapido/liviano). Usa 192K para mas calidad.
const MP3_QUALITY_DEFAULT = (process.env.MP3_QUALITY || "128K").toUpperCase();
const ALLOWED_QUALITIES = new Set(["96K", "128K", "160K", "192K"]);
// Descargas paralelas al generar ZIP ("descargar todo")
const ZIP_CONCURRENCY = Math.min(Math.max(parseInt(process.env.ZIP_CONCURRENCY, 10) || 3, 1), 4);
const YTDLP_FRAGMENTS = Math.min(Math.max(parseInt(process.env.YTDLP_FRAGMENTS, 10) || 4, 1), 8);
// Cache local de MP3 para evitar reconvertir (acelera mucho repeticiones)
const CACHE_DIR = path.join(__dirname, "cache");
const LOGS_DIR = path.join(__dirname, "logs");
try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch {}
try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch {}

function ytdlpBaseArgs() {
  // En redes donde IPv4 no tiene salida (caso comun: solo IPv6), forzar IPv6 evita errores.
  // En Windows yt-dlp no escribe UTF-8 por defecto y las tildes llegan rotas
  const args = ["--encoding", "utf-8"];
  if (FORCE_IPV6) args.push("--force-ipv6");
  // Usar runtime JS de Node para resolver retos de YouTube (evita 403 en algunas descargas)
  if (process.execPath) args.push("--js-runtimes", `node:${process.execPath}`);
  return args;
}

function normalizeQuality(q) {
  const v = String(q || MP3_QUALITY_DEFAULT || "128K").toUpperCase().trim();
  return ALLOWED_QUALITIES.has(v) ? v : "128K";
}

function ytdlpDownloadArgs(target, output, quality = MP3_QUALITY_DEFAULT) {
  // -f bestaudio: obtiene el mejor audio disponible (YouTube) y ffmpeg lo convierte a MP3.
  // --concurrent-fragments acelera formatos DASH/HLS cuando aplica.
  return [
    ...ytdlpBaseArgs(),
    "--no-warnings",
    "--no-playlist",
    "--retries", "3",
    "--fragment-retries", "3",
    "--socket-timeout", "20",
    "--concurrent-fragments", String(YTDLP_FRAGMENTS),
    "-f", "bestaudio[ext=m4a]/bestaudio/best",
    "-x", "--audio-format", "mp3",
    "--audio-quality", normalizeQuality(quality),
    "--ffmpeg-location", FFMPEG,
    "--no-mtime",
    "-o", output,
    target,
  ];
}

async function runWithRetry(cmd, args, { timeout = 120000, retries = 1, onOutput } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await run(cmd, args, { timeout, onOutput });
    } catch (err) {
      lastErr = err;
      if (String(err.message).startsWith("Timeout")) break;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
  }
  throw lastErr;
}

function qualityTag(quality = MP3_QUALITY_DEFAULT) {
  return normalizeQuality(quality).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function cacheFileForId(id, quality = MP3_QUALITY_DEFAULT) {
  const safeId = String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) return null;
  return path.join(CACHE_DIR, `${safeId}-${qualityTag(quality)}.mp3`);
}

function logErrorLine(scope, err) {
  try {
    const line = `[${new Date().toISOString()}] [${scope}] ${String(err && err.stack || err).replace(/\s+/g, " ").slice(0, 1000)}
`;
    fs.appendFileSync(path.join(LOGS_DIR, "app.log"), line, "utf8");
  } catch {}
}

function uniqueName(desired, usedSet) {
  const base = safeFilename(desired).replace(/\.mp3$/i, "");
  let name = base;
  let n = 2;
  while (usedSet.has(name.toLowerCase())) { name = `${base} (${n++})`; }
  usedSet.add(name.toLowerCase());
  return name + ".mp3";
}

async function downloadToFile(target, outFile, { timeout = 20 * 60 * 1000, quality = MP3_QUALITY_DEFAULT, onProgress } = {}) {
  const tmpDir = path.join(os.tmpdir(), "mwtmp-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  fs.mkdirSync(tmpDir, { recursive: true });
  // Usar plantilla para que yt-dlp maneje extension durante extraccion a mp3
  const tmpTemplate = path.join(tmpDir, "audio.%(ext)s");
  const args = ["--newline", ...ytdlpDownloadArgs(target, tmpTemplate, quality)];
  // Avance de una cancion: descarga = 0-70%, conversion a MP3 = 70-100%
  const onOutput = (text) => {
    const pct = [...text.matchAll(/\[download\]\s+([\d.]+)%/g)].pop();
    if (pct) onProgress?.(Math.min(Number(pct[1]), 100) * 0.007);
    if (text.includes("[ExtractAudio]")) onProgress?.(0.7);
  };
  try {
    try {
      await runWithRetry(YTDLP, args, { timeout, retries: 1, onOutput });
    } catch (e) {
      if (!String(e.message).includes("Requested format is not available")) throw e;
      // Segundo intento sin filtro de formato: yt-dlp elige y luego se extrae el audio
      const i = args.indexOf("-f");
      await run(YTDLP, [...args.slice(0, i), ...args.slice(i + 2)], { timeout, onOutput });
    }
  } catch (e) {
    logErrorLine("yt-dlp", e);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    throw e;
  }
  const files = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter(f => f.toLowerCase().endsWith(".mp3")) : [];
  const produced = files.length ? path.join(tmpDir, files[0]) : null;
  if (!produced || !fs.existsSync(produced) || fs.statSync(produced).size === 0) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    throw new Error("No se genero el archivo MP3");
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  try {
    fs.renameSync(produced, outFile);
  } catch {
    // Otro disco: copiar a .part y renombrar, para no dejar MP3 a medias en la cache
    const part = outFile + ".part";
    fs.copyFileSync(produced, part);
    fs.renameSync(part, outFile);
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  return outFile;
}

// Una sola conversion por cancion/calidad a la vez, con limite global de procesos
const inFlight = new Map();

async function ensureCachedMp3(url, quality = MP3_QUALITY_DEFAULT, onProgress) {
  const q = normalizeQuality(quality);
  const target = normalizeYoutubeTarget(url);
  if (!target) throw new Error("URL/ID de YouTube no valido");
  // El id sale de la URL real: el cliente no puede guardar un audio bajo otro id
  const cached = cacheFileForId(youtubeId(url), q);
  if (fs.existsSync(cached) && fs.statSync(cached).size > 0) {
    try { fs.utimesSync(cached, new Date(), new Date()); } catch {} // marcar como usado
    return { file: cached, cached: true, quality: q };
  }
  let pending = inFlight.get(cached);
  if (!pending) {
    pending = limitConversion(() => downloadToFile(target, cached, { quality: q, onProgress }))
      .finally(() => inFlight.delete(cached));
    inFlight.set(cached, pending);
  }
  await pending;
  pruneCache(cached);
  return { file: cached, cached: false, quality: q };
}

// La cache no pasa de este tamano (MB); se borra primero lo usado hace mas tiempo
const CACHE_MAX_BYTES = (Number(process.env.CACHE_MAX_MB) || 2048) * 1024 * 1024;
const newId = () => Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);

function pruneCache(keep) {
  try {
    const pinned = new Set([keep, ...inFlight.keys()]);
    for (const job of zipJobs.values()) for (const f of job.pinned) pinned.add(f);
    const files = fs.readdirSync(CACHE_DIR).filter((n) => n.endsWith(".mp3")).map((n) => {
      const file = path.join(CACHE_DIR, n);
      const st = fs.statSync(file);
      return { file, size: st.size, used: st.mtimeMs };
    }).sort((a, b) => a.used - b.used);
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files) {
      if (total <= CACHE_MAX_BYTES) break;
      if (pinned.has(f.file)) continue;
      try { fs.rmSync(f.file, { force: true }); total -= f.size; } catch {}
    }
  } catch (e) { logErrorLine("cache", e); }
}

function cacheStats() {
  let files = 0, bytes = 0;
  try {
    for (const name of fs.readdirSync(CACHE_DIR)) {
      if (!name.toLowerCase().endsWith('.mp3')) continue;
      const st = fs.statSync(path.join(CACHE_DIR, name));
      if (st.isFile()) { files++; bytes += st.size; }
    }
  } catch {}
  return { files, bytes, bytesText: fmtBytes(bytes) || '0 B', dir: CACHE_DIR };
}

function clearCache() {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(CACHE_DIR)) {
      if (!name.toLowerCase().endsWith('.mp3')) continue;
      fs.rmSync(path.join(CACHE_DIR, name), { force: true });
      removed++;
    }
  } catch {}
  return removed;
}

// Semaforo simple para limitar conversiones simultaneas (evita saturar CPU/red)
function createSemaphore(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(
      (v) => { active--; next(); resolve(v); },
      (e) => { active--; next(); reject(e); }
    );
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}
const limitConversion = createSemaphore(ZIP_CONCURRENCY);

function spawnEnv() {
  const env = { ...process.env };
  // ensure bin dir and ffmpeg's dir are on PATH
  const extra = [];
  if (fs.existsSync(BIN_DIR)) extra.push(BIN_DIR);
  const ffDir = path.dirname(FFMPEG);
  if (ffDir && ffDir !== "." && fs.existsSync(ffDir)) extra.push(ffDir);
  if (extra.length) env.PATH = extra.join(path.delimiter) + path.delimiter + (env.PATH || "");
  return env;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function killTree(child) {
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => child.kill());
    else process.kill(-child.pid, "SIGKILL");
  } catch {}
}

function run(cmd, args, { timeout = 120000, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, env: spawnEnv(), detached: process.platform !== "win32" });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(`Timeout ejecutando ${cmd}`));
    }, timeout);
    child.stdout.on("data", (d) => { const t = d.toString(); stdout += t; onOutput?.(t); });
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(stderr.trim() || `${cmd} salio con codigo ${code}`));
      else resolve({ stdout, stderr });
    });
  });
}

function safeFilename(name) {
  let s = String(name || "audio")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // quitar tildes/diacriticos
    .replace(/[<>:\"/\\|?*\x00-\x1F]/g, " ")
    .replace(/[^\x20-\x7E]/g, " ") // solo ASCII seguro para nombres de archivo
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, ""); // Windows no permite terminar en punto/espacio
  // Nombres cortos: Windows falla al extraer si la ruta pasa de 260 caracteres
  return s.slice(0, 80).replace(/[. ]+$/g, "") || "audio";
}

function estimateMp3Bytes(durationSeconds, quality = MP3_QUALITY_DEFAULT) {
  const dur = Number(durationSeconds);
  if (!Number.isFinite(dur) || dur <= 0) return null;
  const q = normalizeQuality(quality);
  let kbps = 128;
  const m = q.match(/(\d+)/);
  if (m) kbps = Number(m[1]) || 128;
  return Math.round(dur * kbps * 1000 / 8);
}

function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + " " + units[i];
}

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function cleanTitle(title, artist) {
  let t = String(title || "").trim();
  const a = String(artist || "").trim();
  if (!t) return a || "audio";

  t = t
    .replace(/\s*[\(\[]\s*(official\s*(video|audio|music\s*video|lyric\s*video)?|video\s*oficial|audio\s*oficial|videoclip\s*oficial|letra|lyrics?|hd|4k|mv|en\s*vivo|live|con\s*letra|visualizer)\s*[\)\]]/gi, " ")
    .replace(/\s*[\|\-–—:]\s*(official\s*(video|audio|music\s*video)?|video\s*oficial|audio\s*oficial|lyrics?|letra|hd|4k|en\s*vivo|live)\s*$/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!a) return t || "audio";

  const na = norm(a);
  if (!na) return t;

  const lower = t.toLowerCase();
  const aLower = a.toLowerCase();
  if (lower.startsWith(aLower)) {
    let rest = t.slice(a.length).trim();
    rest = rest.replace(/^[\s\-\–\—:\|,]+/, "").trim();
    if (rest) {
      if (norm(rest).includes(na)) return rest;
      return `${rest} - ${a}`;
    }
  }
  for (const sep of [" - ", " – ", " — ", " | "]) {
    if (lower.endsWith((sep + aLower).toLowerCase())) {
      const rest = t.slice(0, t.length - (sep + a).length).trim();
      if (rest) return `${rest} - ${a}`;
    }
  }
  if (norm(t).includes(na)) return t;
  return `${t} - ${a}`;
}

async function ensureYtDlp() {
  try { await run(YTDLP, ["--version"], { timeout: 15000 }); return true; } catch { return false; }
}
async function ensureFfmpeg() {
  try { await run(FFMPEG, ["-version"], { timeout: 15000 }); return true; } catch { return false; }
}

function parseUrl(req) {
  const host = req.headers.host || `localhost:${PORT}`;
  return new URL(req.url, `http://${host}`);
}

function serveStatic(reqUrl, res) {
  const rel = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname;
  const safePath = path.normalize(rel).replace(/^([\\/])+/, "");
  const filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end("Forbidden"); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("No encontrado"); return; }
    const ext = path.extname(filePath).toLowerCase();
    const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" };
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
    res.end(data);
  });
}

async function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.length > limitBytes) { reject(new Error("Body demasiado grande")); try { req.destroy(); } catch {} }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// Resultados de busqueda recientes (30 min)
const searchCache = new Map();
const isInCache = (id) => {
  const f = cacheFileForId(id, MP3_QUALITY_DEFAULT);
  return Boolean(f && fs.existsSync(f));
};

async function handleSearch(reqUrl, res) {
  const q = String(reqUrl.searchParams.get("q") || "").trim().slice(0, 120);
  const limit = Math.min(Math.max(parseInt(reqUrl.searchParams.get("limit"), 10) || 10, 1), 25);
  const mode = String(reqUrl.searchParams.get("mode") || "artist").trim();
  if (!q) return sendJson(res, 400, { error: "Falta el parametro q (artista o busqueda)" });

  const isCategory = mode === "category";
  // Categoria (genero/epoca): se combinan dos busquedas para tener mas variedad de artistas
  const terms = mode === "raw" ? [q] : isCategory ? [`${q} exitos`, `${q} clasicos canciones`] : [`${q} canciones oficiales`];
  const searchTerm = terms[0];
  const perTerm = isCategory ? Math.min(limit * 2, 40) : limit;
  const searchKey = `${mode}|${limit}|${q.toLowerCase()}`;
  const hit = searchCache.get(searchKey);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) {
    const items = hit.data.items.map((x) => ({ ...x, inCache: isInCache(x.id) }));
    return sendJson(res, 200, { ...hit.data, query: q, items });
  }

  try {
    const argsFor = (term) => [
      ...ytdlpBaseArgs(),
      "--no-warnings", "--skip-download", "--flat-playlist",
      // --print reduce overhead y evita JSON grande
      "--print", "%(id)s\t%(title)s\t%(uploader)s\t%(duration)s\t%(view_count)s\t%(webpage_url)s\t%(thumbnail)s\t%(filesize_approx)s",
      `ytsearch${perTerm}:${term}`
    ];
    const outputs = await Promise.all(terms.map((t) => run(YTDLP, argsFor(t), { timeout: 60000 })));
    // Intercalar los resultados de cada busqueda
    const lists = outputs.map((o) => o.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    const lines = [];
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i]) lines.push(l[i]);
    let items = lines.map((line) => {
      const [id, title, channel, duration, views, url, thumbnail, filesizeApprox] = line.split("\t");
      const dur = Number(duration);
      const mins = Number.isFinite(dur) && dur > 0 ? Math.floor(dur / 60) : 0;
      const secs = Number.isFinite(dur) && dur > 0 ? dur % 60 : 0;
      const rawTitle = title || "Sin titulo";
      const downloadName = safeFilename(cleanTitle(rawTitle, isCategory ? "" : q));
      const sourceSize = (filesizeApprox && filesizeApprox !== "NA" && Number(filesizeApprox)) ? Number(filesizeApprox) : null;
      // Estimacion por defecto (128K); el frontend recalcula segun la calidad seleccionada
      const mp3Estimate = estimateMp3Bytes(dur, MP3_QUALITY_DEFAULT);
      const sizeBytes = mp3Estimate || sourceSize || null;
      const cached = cacheFileForId(id, MP3_QUALITY_DEFAULT);
      const inCache = Boolean(cached && fs.existsSync(cached) && fs.statSync(cached).size > 0);
      return {
        id: id || "",
        title: rawTitle,
        downloadName,
        channel: channel || "",
        duration: Number.isFinite(dur) ? dur : null,
        durationText: Number.isFinite(dur) && dur > 0 ? `${mins}:${String(secs).padStart(2, "0")}` : "",
        views: views && views !== "NA" ? Number(views) : null,
        sizeBytes: sizeBytes,
        sizeText: fmtBytes(sizeBytes),
        sizeIsEstimate: Boolean(mp3Estimate),
        inCache,
        url: url || (id ? `https://www.youtube.com/watch?v=${id}` : ""),
        // Al buscar, yt-dlp devuelve "NA" en este campo: se usa la miniatura del video (16:9)
        thumbnail: /^https:\/\//.test(thumbnail) ? thumbnail : `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`
      };
    }).filter((x) => x.id);
    if (isCategory) {
      // Solo canciones sueltas (1.5 a 10 min): fuera mixes y shorts, sin repetidos
      const seen = new Set();
      items = items.filter((x) => {
        const key = norm(x.title);
        if (x.duration < 90 || x.duration > 600 || seen.has(x.id) || (key && seen.has(key))) return false;
        seen.add(x.id); seen.add(key);
        return true;
      }).slice(0, limit);
    }
    const data = { query: q, searchTerm, items, qualityDefault: MP3_QUALITY_DEFAULT };
    if (items.length) searchCache.set(searchKey, { at: Date.now(), data });
    if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
    sendJson(res, 200, data);
  } catch (err) {
    const msg = String(err.message || err);
    logErrorLine("search", msg);
    if (msg.includes("ENOENT") || msg.toLowerCase().includes("is not recognized") || msg.toLowerCase().includes("not found")) {
      return sendJson(res, 500, { error: "yt-dlp no esta instalado o no se encuentra.", hint: "Ejecuta install-deps.ps1 en esta carpeta (con internet) o instala: winget install yt-dlp.yt-dlp y winget install Gyan.FFmpeg" });
    }
    sendJson(res, 500, { error: "Error buscando en YouTube", detail: msg.slice(0, 500) });
  }
}

function youtubeId(raw) {
  const s = String(raw || "");
  const m = s.match(/^(?:(?:https?:\/\/)?(?:(?:www\.|m\.)?youtube\.com\/watch\?v=|youtu\.be\/|music\.youtube\.com\/watch\?v=))?([\w-]{11})(?:[?&#]\S*)?$/i);
  return m ? m[1] : null;
}
function normalizeYoutubeTarget(raw) {
  const id = youtubeId(raw);
  return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

function handleDownload(reqUrl, req, res) {
  const rawUrl = String(reqUrl.searchParams.get("url") || "").trim();
  const title = String(reqUrl.searchParams.get("title") || "audio").trim().slice(0, 180);
  const artist = String(reqUrl.searchParams.get("artist") || "").trim().slice(0, 120);
  const quality = normalizeQuality(reqUrl.searchParams.get("quality") || MP3_QUALITY_DEFAULT);
  if (!rawUrl) return sendJson(res, 400, { error: "Falta el parametro url" });
  if (!youtubeId(rawUrl)) return sendJson(res, 400, { error: "URL/ID de YouTube no valido" });

  const finalName = safeFilename(cleanTitle(title, artist)) + ".mp3";

  ensureCachedMp3(rawUrl, quality)
    .then(({ file, cached }) => {
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
        if (!res.headersSent) sendJson(res, 500, { error: "No se pudo generar el MP3" });
        return;
      }
      const stat = fs.statSync(file);
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": stat.size,
        "Content-Disposition": `attachment; filename="${finalName.replace(/[^A-Za-z0-9._ -]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(finalName)}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "none",
        "X-Cache": cached ? "HIT" : "MISS",
        "X-Quality": quality,
      });
      pipeline(fs.createReadStream(file), res).catch(() => {});
    })
    .catch((err) => {
      const msg = String(err && err.message || err);
      logErrorLine("download", msg);
      if (res.headersSent) { try { res.destroy(); } catch {}; return; }
      const hint = msg.toLowerCase().includes("ffmpeg")
        ? "Falta ffmpeg. Ejecuta install-deps.ps1 en esta carpeta o instala: winget install Gyan.FFmpeg"
        : undefined;
      if (msg.includes("ENOENT") || msg.toLowerCase().includes("is not recognized")) {
        return sendJson(res, 500, { error: "yt-dlp no esta instalado o no se encuentra.", hint: "Ejecuta install-deps.ps1 en esta carpeta o instala: winget install yt-dlp.yt-dlp" });
      }
      if (msg.includes("403")) {
        return sendJson(res, 500, { error: "YouTube rechazo la descarga (403). Ejecuta update-ytdlp.cmd y vuelve a intentar.", detail: msg.slice(0, 800) });
      }
      sendJson(res, 500, { error: "Fallo la descarga/conversion", detail: msg.slice(0, 800), hint });
    });
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf, prev = 0) {
  if (zlib.crc32) return zlib.crc32(buf, prev); // Node >= 20.15 / 22.2
  let c = ~prev >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
async function crc32File(file) {
  let c = 0;
  for await (const chunk of fs.createReadStream(file)) c = crc32(chunk, c);
  return c;
}
function dosDateTime(d = new Date()) {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const date = (((Math.max(1980, d.getFullYear()) - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}
async function streamZipStore(res, files, zipName, { okCount, failCount } = {}) {
  // files: [{name, path, size, crc32}]
  const ok = okCount ?? files.filter(f => f.name.toLowerCase().endsWith('.mp3')).length;
  const fail = failCount ?? 0;
  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${zipName.replace(/[^A-Za-z0-9._ -]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    "Cache-Control": "no-store",
    // Tamano exacto (ZIP sin compresion) para que el navegador muestre el avance
    "Content-Length": files.reduce((n, f) => n + f.size + 76 + 2 * Buffer.byteLength(f.name), 22),
    "X-Download-Ok": String(ok),
    "X-Download-Fail": String(fail),
  });
  const central = [];
  let offset = 0;
  const { time, date } = dosDateTime(new Date());
  // Si el navegador cancela, lanzar error en vez de quedarse colgado
  const write = (buf) => new Promise((resolve, reject) => {
    if (res.destroyed) return reject(new Error("Descarga cancelada por el cliente"));
    res.write(buf, (err) => err ? reject(err) : resolve());
  });
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const size = f.size;
    const crc = f.crc32 >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6);  // flags
    local.writeUInt16LE(0, 8);  // method store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    await write(local);
    await write(nameBuf);

    for await (const chunk of fs.createReadStream(f.path)) await write(chunk);

    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4); // ver made
    c.writeUInt16LE(20, 6); // ver needed
    c.writeUInt16LE(0, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(time, 12);
    c.writeUInt16LE(date, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(size, 20);
    c.writeUInt32LE(size, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt16LE(0, 30); // extra
    c.writeUInt16LE(0, 32); // comment
    c.writeUInt16LE(0, 34); // disk
    c.writeUInt16LE(0, 36); // attrs
    c.writeUInt32LE(0, 38); // ext attrs
    c.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([c, nameBuf]));
    offset += local.length + nameBuf.length + size;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  await write(centralBuf);
  await write(end);
  await new Promise((resolve) => res.end(resolve));
}

// ZIP en dos pasos: se prepara en segundo plano y luego el navegador lo baja directo a disco
const zipJobs = new Map();
const JOB_TTL = 30 * 60 * 1000;

function dropJob(id) {
  const job = zipJobs.get(id);
  if (!job) return;
  zipJobs.delete(id);
  try { fs.rmSync(job.tmpBase, { recursive: true, force: true }); } catch {}
  pruneCache();
}

async function handleDownloadAll(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readBody(req)) || "{}") || {};
  } catch (e) {
    return sendJson(res, 400, { error: "JSON invalido", detail: String(e.message || e) });
  }

  const artist = String(payload.artist || "artista").trim().slice(0, 120);
  const quality = normalizeQuality(payload.quality || MP3_QUALITY_DEFAULT);
  const items = Array.isArray(payload.items) ? payload.items.slice(0, 100) : [];
  if (!items.length) return sendJson(res, 400, { error: "No hay canciones para descargar" });

  const usedByFolder = new Map();
  const folderOf = (it) => safeFilename(it?.artist || artist);
  const multi = new Set(items.map(folderOf)).size > 1;
  const cleanItems = items.map((it) => {
    const url = String(it?.url || "").trim();
    const title = String(it?.title || "audio").trim().slice(0, 180);
    if (!youtubeId(url)) return null;
    const folder = folderOf(it);
    if (!usedByFolder.has(folder)) usedByFolder.set(folder, new Set());
    const baseName = safeFilename(cleanTitle(title, it?.category ? "" : String(it?.artist || artist)));
    const fileName = (multi ? folder + "/" : "") + uniqueName(baseName + ".mp3", usedByFolder.get(folder));
    return { url, title, fileName };
  }).filter(Boolean);
  if (!cleanItems.length) return sendJson(res, 400, { error: "No hay URLs validas para descargar" });

  const id = newId();
  const job = {
    total: cleanItems.length, done: 0, failed: 0, active: {}, phase: "converting", failures: [], files: [],
    zipName: (multi ? "musica" : folderOf(items[0])) + ".zip",
    tmpBase: path.join(os.tmpdir(), "music-web-" + id),
    pinned: new Set(cleanItems.map((it) => cacheFileForId(youtubeId(it.url), quality))),
    seen: Date.now(),
  };
  zipJobs.set(id, job);
  buildJob(id, job, cleanItems, quality).catch((err) => {
    logErrorLine("zip", err);
    job.phase = "error";
    job.error = String(err.message || err).slice(0, 500);
  });
  sendJson(res, 202, { id });
}

async function buildJob(id, job, cleanItems, quality) {
  fs.mkdirSync(job.tmpBase, { recursive: true });
  const textFile = async (name, diskName, text) => {
    const file = path.join(job.tmpBase, diskName);
    fs.writeFileSync(file, text, "utf8");
    return { name, path: file, size: fs.statSync(file).size, crc32: await crc32File(file), isError: true };
  };
  const results = new Array(cleanItems.length).fill(null);
  let index = 0;
  const worker = async () => {
    // Si el navegador deja de preguntar por 5 min (se cerro la pagina), no seguir convirtiendo
    while (Date.now() - job.seen < 5 * 60 * 1000) {
      const i = index++;
      if (i >= cleanItems.length) break;
      const it = cleanItems[i];
      try {
        const { file } = await ensureCachedMp3(it.url, quality, (f) => { job.active[i] = { title: it.title, fraction: f }; });
        results[i] = { name: it.fileName, path: file, size: fs.statSync(file).size, crc32: await crc32File(file) };
      } catch (err) {
        let msg = String(err && err.message || err).slice(0, 400);
        if (msg.includes("Requested format is not available")) msg = "YouTube no ofrece un formato descargable para este video. Ejecuta update-ytdlp.cmd o elige otra version. " + msg;
        job.failures.push({ index: i + 1, title: it.title, error: msg });
        logErrorLine("zip-item", msg);
        const name = `${String(i + 1).padStart(2, "0")} - ${safeFilename(it.title)}.ERROR.txt`;
        results[i] = await textFile(name, name, msg);
        job.failed++;
      }
      delete job.active[i];
      job.done++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(ZIP_CONCURRENCY, cleanItems.length) }, () => worker()));

  if (job.done < cleanItems.length) return dropJob(id);
  setTimeout(() => dropJob(id), JOB_TTL).unref();
  if (job.failed === cleanItems.length) {
    job.phase = "error";
    job.error = "No se pudo descargar ninguna cancion. " + job.failures[0].error;
    return;
  }
  if (job.failed) {
    results.push(await textFile("ERRORES.txt", "ERRORES.txt", [
      `No se pudieron descargar ${job.failed} de ${cleanItems.length} canciones.`, "",
      ...job.failures.map((f) => `#${f.index} - ${f.title}: ${f.error}`),
    ].join("\n")));
  }
  job.files = results.filter(Boolean);
  job.phase = "ready";
}

function handleProgress(reqUrl, res) {
  const job = zipJobs.get(reqUrl.searchParams.get("id"));
  if (!job) return sendJson(res, 404, { error: "La descarga ya no existe" });
  job.seen = Date.now();
  const { total, done, failed, active, phase, error, zipName } = job;
  sendJson(res, 200, { total, done, failed, active, phase, error, zipName });
}

async function handleZip(reqUrl, res) {
  const job = zipJobs.get(reqUrl.searchParams.get("id"));
  if (!job || job.phase !== "ready") return sendJson(res, 404, { error: "El ZIP ya no esta disponible. Vuelve a generarlo." });
  await streamZipStore(res, job.files, job.zipName, { okCount: job.total - job.failed, failCount: job.failed });
}

// Pide usuario (cualquiera) y la contrasena definida en APP_PASSWORD
const sha = (text) => crypto.createHash("sha256").update(text).digest();
function isAuthorized(req) {
  if (!APP_PASSWORD) return true;
  const [scheme, encoded] = String(req.headers.authorization || "").split(" ");
  if (scheme !== "Basic" || !encoded) return false;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  return crypto.timingSafeEqual(sha(password), sha(APP_PASSWORD));
}

// Evita que otras webs abiertas en el navegador usen la API (CSRF / DNS rebinding)
function isAllowedRequest(req) {
  if (req.headers["sec-fetch-site"] === "cross-site" && req.url.startsWith("/api/")) return false;
  if (HOST !== "127.0.0.1") return true;
  const allowed = (value) => /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(value) || value === CODESPACE_HOST;
  if (!allowed(req.headers.host || "")) return false;
  const origin = req.headers.origin;
  return !origin || allowed(origin.replace(/^https?:\/\//i, ""));
}

async function route(req, res) {
  if (req.url === "/healthz") return sendJson(res, 200, { ok: true });
  if (!isAuthorized(req)) {
    // Pausa para frenar los intentos de adivinar la contrasena
    if (req.headers.authorization) await new Promise((r) => setTimeout(r, 1500));
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="MusicDown", charset="UTF-8"' });
    return res.end("Acceso restringido");
  }
  if (!isAllowedRequest(req)) return sendJson(res, 403, { error: "Origen no permitido" });
  const reqUrl = parseUrl(req);

  if (req.method === "GET" && reqUrl.pathname === "/api/health") {
    const hasYtDlp = await ensureYtDlp();
    const hasFfmpeg = await ensureFfmpeg();
    return sendJson(res, 200, { ok: true, ytDlp: hasYtDlp, ffmpeg: hasFfmpeg, ytdlpPath: YTDLP, ffmpegPath: FFMPEG, binDir: BIN_DIR, qualityDefault: MP3_QUALITY_DEFAULT, zipConcurrency: ZIP_CONCURRENCY, cache: cacheStats() });
  }
  if (req.method === "GET" && reqUrl.pathname === "/api/config") {
    return sendJson(res, 200, { qualityDefault: MP3_QUALITY_DEFAULT, qualities: Array.from(ALLOWED_QUALITIES), zipConcurrency: ZIP_CONCURRENCY });
  }
  if (req.method === "GET" && reqUrl.pathname === "/api/cache") {
    return sendJson(res, 200, cacheStats());
  }
  if (req.method === "POST" && reqUrl.pathname === "/api/cache/clear") {
    const removed = clearCache();
    return sendJson(res, 200, { ok: true, removed, ...cacheStats() });
  }
  if (req.method === "GET" && reqUrl.pathname === "/api/progress") return handleProgress(reqUrl, res);
  if (req.method === "GET" && reqUrl.pathname === "/api/zip") return handleZip(reqUrl, res);
  if (req.method === "GET" && reqUrl.pathname === "/api/search") {
    return handleSearch(reqUrl, res);
  }
  if (req.method === "GET" && reqUrl.pathname === "/api/download") {
    return handleDownload(reqUrl, req, res);
  }
  if (req.method === "POST" && reqUrl.pathname === "/api/download-all") {
    return handleDownloadAll(req, res);
  }
  if (req.method === "GET") {
    return serveStatic(reqUrl, res);
  }

  sendJson(res, 405, { error: "Metodo no permitido" });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    logErrorLine("server", err);
    if (res.headersSent) res.destroy();
    else sendJson(res, 500, { error: "Error interno" });
  });
});

server.listen(PORT, HOST, () => {
  pruneCache();
  console.log(`Music web lista en http://localhost:${PORT}`);
  console.log(`Usando yt-dlp: ${YTDLP}`);
  console.log(`Usando ffmpeg: ${FFMPEG}`);
  console.log(`Bin local: ${BIN_DIR}`);
  console.log("Nota: requiere yt-dlp y ffmpeg. Si faltan, ejecuta install-deps.ps1 (con internet).");
});

