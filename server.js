// Fresher's Day gate: verifies entry-pass QR codes and admits each pass once.
// Config (environment variables):
//   DATABASE_URL    Postgres connection string (passes and check-ins are stored here)
//   GATE_PIN        PIN volunteers type to unlock the scanner
//   SESSION_SECRET  random string used to sign login cookies
//   SYNC_KEY        shared secret the Google Sheet script sends with /api/sync
//   PASSES_JSON     optional first-boot seed: {"<sha256 of QR text>": {"name": "...", "usn": "..."}}
// The participant list comes from the registration Google Sheet (see apps-script/Code.gs);
// no participant data is stored in this repository.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");
const QRCode = require("qrcode");
const { renderPass } = require("./passimg");

const PORT = process.env.PORT || 3000;
const PIN = process.env.GATE_PIN || "";
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const SYNC_KEY = process.env.SYNC_KEY || "";
const SESSION_HOURS = 18;
const EVENT_DATE = process.env.EVENT_DATE || "19 December 2026";
const CODE_RE = /^FD26\|([A-Za-z0-9]{1,20})\|([A-Za-z0-9_-]{16,64})$/;

if (!PIN) console.warn("GATE_PIN is not set: nobody can log in.");
if (!SYNC_KEY) console.warn("SYNC_KEY is not set: the sheet cannot sync.");

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

// ---- passes (cached in memory, stored in Postgres) ----------------------
let byHash = new Map();
let byUsn = new Map();
// For the Send passes page. Phone numbers and pass links are held in memory only (never in the
// database); the sheet sends them with every sync, at most 5 minutes apart.
let contacts = new Map(); // usn -> { token, phone, regAt }
// Who has been sent their pass on WhatsApp: usn -> { sent, at, by }. Stored in the database.
const sends = new Map();
async function setSent(usn, sent, by) {
  const rec = { sent: !!sent, at: new Date(), by: String(by || "").slice(0, 40) };
  if (pool) await pool.query(
    "INSERT INTO sends (usn, sent, at, by) VALUES ($1, $2, now(), $3) ON CONFLICT (usn) DO UPDATE SET sent = $2, at = now(), by = $3",
    [usn, rec.sent, rec.by]);
  sends.set(usn, rec);
  return rec;
}
function cleanPhone(v) {
  let d = String(v || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? "91" + d : "";
}
function waText(pass, link) {
  return `Hi ${pass.name}! \u{1F389}\n\nYour entry pass for *NIAT Fresher's Day 2026* is ready \u2728\n\u{1F4C5} *Date:* ${EVENT_DATE}\n\n` +
    `\u{1F39F}\uFE0F *Open your pass:* ${link}\n\n\u{1FAAA} Show the QR code at the gate along with your college ID. ` +
    `It works for one entry only, so please don't share this link.\n\nSee you there! \u{1F973}`;
}
// Same tidying as the printed passes: names typed in all caps or all lowercase get title case.
function tidyName(n) {
  n = String(n).replace(/\s+/g, " ").trim();
  if (!n.includes("@") && (n === n.toLowerCase() || n === n.toUpperCase()))
    n = n.toLowerCase().replace(/(^|[\s.])([a-z])/g, (m, a, c) => a + c.toUpperCase());
  return n;
}
function setPasses(list) {
  const h = new Map(), u = new Map();
  for (const p of list) {
    const pass = { name: tidyName(p.name), usn: String(p.usn), attending: p.attending !== false };
    h.set(String(p.hash).toLowerCase(), pass);
    u.set(pass.usn, pass);
  }
  byHash = h; byUsn = u;
}
function seedFromEnv() {
  try {
    return Object.entries(JSON.parse(process.env.PASSES_JSON || "{}"))
      .map(([hash, p]) => ({ hash, name: p.name, usn: p.usn, attending: true }));
  } catch (e) {
    console.error("PASSES_JSON is not valid JSON:", e.message);
    return [];
  }
}

// ---- database ---------------------------------------------------------------
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 5,
    })
  : null;

// In-memory fallback for local testing without Postgres.
const mem = new Map();

async function init() {
  if (!pool) {
    console.warn("DATABASE_URL not set: using in-memory storage (testing only).");
    setPasses(seedFromEnv());
    return console.log(`Loaded ${byHash.size} passes`);
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS checkins (
    usn TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    method TEXT NOT NULL,
    gate TEXT NOT NULL DEFAULT ''
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS passes (
    hash TEXT PRIMARY KEY,
    usn TEXT NOT NULL,
    name TEXT NOT NULL,
    attending BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sends (
    usn TEXT PRIMARY KEY,
    sent BOOLEAN NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    by TEXT NOT NULL DEFAULT ''
  )`);
  for (const r of (await pool.query("SELECT usn, sent, at, by FROM sends")).rows) sends.set(r.usn, { sent: r.sent, at: r.at, by: r.by });
  const n = (await pool.query("SELECT count(*)::int AS n FROM passes")).rows[0].n;
  if (n === 0) {
    const seed = seedFromEnv();
    if (seed.length) await savePasses(seed);
  }
  await loadPasses();
  console.log(`Loaded ${byHash.size} passes`);
}

async function loadPasses() {
  if (!pool) return;
  const r = await pool.query("SELECT hash, usn, name, attending FROM passes");
  setPasses(r.rows);
}

// Replace the whole roster in one transaction (the sheet is the source of truth).
async function savePasses(list) {
  if (!pool) return setPasses(list);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("DELETE FROM passes");
    for (const p of list) {
      await c.query("INSERT INTO passes (hash, usn, name, attending) VALUES ($1, $2, $3, $4) ON CONFLICT (hash) DO NOTHING",
        [p.hash, p.usn, p.name, p.attending]);
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
  await loadPasses();
}

async function listCheckins() {
  if (!pool) return [...mem.values()];
  const r = await pool.query("SELECT usn, name, at, method, gate FROM checkins ORDER BY at DESC");
  return r.rows.map((x) => ({ ...x, at: new Date(x.at).getTime() }));
}

async function getCheckin(usn) {
  if (!pool) return mem.get(usn) || null;
  const r = await pool.query("SELECT usn, name, at, method, gate FROM checkins WHERE usn = $1", [usn]);
  return r.rows[0] ? { ...r.rows[0], at: new Date(r.rows[0].at).getTime() } : null;
}

// Atomic: only the first admit for a USN succeeds.
async function admit(pass, method, gate) {
  if (!pool) {
    if (mem.has(pass.usn)) return { ok: false, checkin: mem.get(pass.usn) };
    const c = { usn: pass.usn, name: pass.name, at: Date.now(), method, gate };
    mem.set(pass.usn, c);
    return { ok: true, checkin: c };
  }
  const r = await pool.query(
    `INSERT INTO checkins (usn, name, method, gate) VALUES ($1, $2, $3, $4)
     ON CONFLICT (usn) DO NOTHING RETURNING usn, name, at, method, gate`,
    [pass.usn, pass.name, method, gate]
  );
  if (r.rows[0]) return { ok: true, checkin: { ...r.rows[0], at: new Date(r.rows[0].at).getTime() } };
  return { ok: false, checkin: await getCheckin(pass.usn) };
}

async function undo(usn) {
  if (!pool) return mem.delete(usn);
  await pool.query("DELETE FROM checkins WHERE usn = $1", [usn]);
}

// ---- sessions ---------------------------------------------------------------
// The PIN is part of the signing key, so changing GATE_PIN logs every phone out.
const SIGN_KEY = crypto.createHash("sha256").update(SECRET + "\u0000" + PIN).digest();
function sign(v) {
  return crypto.createHmac("sha256", SIGN_KEY).update(v).digest("base64url");
}
function makeSession() {
  const exp = Date.now() + SESSION_HOURS * 3600e3;
  const body = `${exp}.${crypto.randomBytes(8).toString("hex")}`;
  return `${body}.${sign(body)}`;
}
function validSession(tok) {
  if (!tok) return false;
  const i = tok.lastIndexOf(".");
  if (i < 0) return false;
  const body = tok.slice(0, i), sig = tok.slice(i + 1);
  const good = sign(body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
  return Number(body.split(".")[0]) > Date.now();
}
function cookie(req, name) {
  const m = (req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : "";
}
function pinOk(pin) {
  const a = crypto.createHash("sha256").update(String(pin || "")).digest();
  const b = crypto.createHash("sha256").update(PIN).digest();
  return PIN.length > 0 && crypto.timingSafeEqual(a, b);
}

// Login rate limits. On Render, requests arrive via Cloudflare, which always sets
// CF-Connecting-IP to the real visitor address (a value sent by the client is overwritten).
// X-Forwarded-For looks like "<visitor>, <cloudflare>, <render>": anything before those last
// entries is whatever the client sent, so it is never trusted on its own.
const WINDOW = 10 * 60e3, PER_IP = 8, GLOBAL = 40;
const tries = new Map();
let globalFails = [];
function clientIp(req) {
  const cf = String(req.headers["cf-connecting-ip"] || "").trim();
  if (cf) return cf;
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (xff.length >= 3) return xff[xff.length - 3];
  return req.socket.remoteAddress || "";
}
function prune(now) {
  globalFails = globalFails.filter((x) => now - x < WINDOW);
  if (tries.size > 5000) for (const [ip, t] of tries) if (!t.some((x) => now - x < WINDOW)) tries.delete(ip);
}
function limited(ip) {
  const now = Date.now();
  prune(now);
  const t = (tries.get(ip) || []).filter((x) => now - x < WINDOW);
  tries.set(ip, t);
  // Global cap: even an attacker spread over many addresses gets at most 40 guesses per 10 minutes.
  return t.length >= PER_IP || globalFails.length >= GLOBAL;
}
function recordFail(ip) {
  const now = Date.now();
  (tries.get(ip) || tries.set(ip, []).get(ip)).push(now);
  globalFails.push(now);
}

// ---- http -----------------------------------------------------------------
const INDEX = path.join(__dirname, "public", "index.html");
const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cross-Origin-Opener-Policy": "same-origin",
};
// Scanner page CSP: only this server's scripts plus the page's own inline script (by hash).
const INDEX_HTML = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
const inlineHashes = [...INDEX_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`).join(" ");
const CSP_APP = ["default-src 'self'", `script-src 'self' ${inlineHashes}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src https://fonts.gstatic.com",
  "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'",
  "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "object-src 'none'"].join("; ");
const SEND_HTML = fs.readFileSync(path.join(__dirname, "public", "send.html"), "utf8");
const sendHashes = [...SEND_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`).join(" ");
const CSP_SEND = CSP_APP.replace(`script-src 'self' ${inlineHashes}`, `script-src 'self' ${sendHashes}`);
const CSP_PASS = "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const JSQR = fs.readFileSync(require.resolve("jsqr/dist/jsQR.js"));
const STATIC = {
  "/logo.png": ["image/png", fs.readFileSync(path.join(__dirname, "public", "logo.png"))],
  "/scene.svg": ["image/svg+xml", fs.readFileSync(path.join(__dirname, "public", "scene.svg"))],
};

function send(res, code, obj, extra = {}) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY, ...extra });
  res.end(JSON.stringify(obj));
}
function readJson(req, max = 10000) {
  return new Promise((resolve) => {
    let d = "", done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    req.on("data", (c) => { d += c; if (d.length > max) { finish({}); req.destroy(); } });
    req.on("end", () => { try { finish(JSON.parse(d || "{}")); } catch { finish({}); } });
    req.on("close", () => finish({}));
    req.on("error", () => finish({}));
  });
}
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Rendered pass images, kept in memory (about 200 KB each) and redrawn if the name changes.
const PASS_CACHE = new Map();
function passImage(hash, pass, code, w) {
  const key = `${hash}:${w}:${pass.name}`;
  let png = PASS_CACHE.get(key);
  if (!png) {
    png = renderPass({ name: pass.name, usn: pass.usn, code, date: EVENT_DATE }, w);
    if (PASS_CACHE.size >= 400) PASS_CACHE.delete(PASS_CACHE.keys().next().value);
    PASS_CACHE.set(key, png);
  }
  return png;
}

function passPage(pass, svg, pngPath, passPath, origin) {
  const head = `<div class="top">
      <div class="row"><img class="logo" src="/logo.png" alt="NIAT logo"><span class="tag">ENTRY PASS</span></div>
      <div class="pre">NIAT Bengaluru presents</div>
      <h1>Fresher's Day<br>2026</h1>
      <span class="pill">Books down, party up!</span>
      <img class="scene" src="/scene.svg" alt="Cartoon freshers celebrating">
    </div>`;
  const body = pass
    ? `<img class="passimg" src="${escHtml(passPath)}" width="1080" height="1620" alt="Fresher's Day 2026 entry pass for ${escHtml(pass.name)}, USN ${escHtml(pass.usn)}">
      <a class="dl" href="${escHtml(passPath)}?download=1" download="Freshers_Day_Pass_${escHtml(pass.usn)}.png">Download pass</a>
      <a class="dl2" href="${escHtml(pngPath)}" download="Freshers_Day_QR_${escHtml(pass.usn)}.png">Download QR code only</a>
      <p class="tip">Save the pass to your phone so you can show it even without internet. Show it at the gate with your college ID. Don't share this link.</p>`
    : `<div class="card">${head}<div class="paper"><div class="name">Pass not found</div><p class="note" style="text-align:left">This link isn't a valid Fresher's Day pass. Check that you copied the whole link.</p></div></div>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="theme-color" content="#991b1b"><link rel="icon" href="/logo.png"><title>Fresher's Day pass</title>
${pass ? `<meta property="og:type" content="website"><meta property="og:title" content="Your Fresher's Day 2026 pass">
<meta property="og:description" content="NIAT Bengaluru · 19 December 2026 · Show it at the gate with your college ID">
<meta property="og:image" content="${escHtml(origin + passPath)}?w=600"><meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="600"><meta property="og:image:height" content="900">` : ""}
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@700;800&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
body{margin:0;background:#680211;font:16px/1.5 Inter,system-ui,sans-serif;color:#2f2028;display:flex;flex-direction:column;align-items:center;padding:20px 14px}
.card{max-width:400px;width:100%;border-radius:22px;overflow:hidden;box-shadow:0 10px 40px #0005}
.top{background:#991b1b;color:#fff;padding:22px 22px 0}
.row{display:flex;justify-content:space-between;align-items:center}.logo{height:52px;width:auto}
.tag{color:#fcd34d;font-size:12px;font-weight:600;letter-spacing:.1em}
.pre{color:#ffe9e4;font-size:14px;margin-top:12px}
h1{margin:4px 0 0;font:800 38px/1.02 "Plus Jakarta Sans",Inter,sans-serif}
.pill{display:inline-block;margin-top:12px;background:#fcd34d;color:#450a0a;border-radius:999px;padding:4px 12px;font:800 13px "Plus Jakarta Sans",sans-serif}
.scene{display:block;width:calc(100% + 44px);margin:8px -22px 0;height:auto}
.paper{background:#fff5e4 repeating-linear-gradient(to bottom,transparent 0 27px,#ecd9c6 27px 28px);padding:18px 22px 16px;border-left:3px double #f8a5a5}
.lbl{font-size:11px;color:#6b5b63;font-weight:600;letter-spacing:.08em}
.name{font:800 26px/1.15 "Plus Jakarta Sans",Inter,sans-serif;overflow-wrap:anywhere;margin-bottom:10px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}.val{font-size:18px;font-weight:600}
.qr{width:72%;margin:16px auto 6px;background:#fff;padding:10px;border:2px solid #991b1b;border-radius:16px}.qr svg{width:100%;height:auto;display:block}
.note{color:#6b5b63;font-size:13px;text-align:center;margin:8px 0 0}
.passimg{display:block;width:100%;max-width:420px;height:auto;border-radius:22px;box-shadow:0 10px 40px #0005}
.dl2{display:block;margin-top:10px;color:#fcd34d;font-weight:600;font-size:15px}
.dl{display:block;max-width:420px;width:100%;margin-top:14px;padding:14px;border-radius:12px;background:#fcd34d;color:#450a0a;text-align:center;font:800 16px "Plus Jakarta Sans",sans-serif;text-decoration:none;box-sizing:border-box}
.tip{color:#ffe9e4;font-size:13px;max-width:400px;text-align:center}
</style></head><body>${body}</body></html>`;
}

const clean = (s, n = 40) => String(s || "").replace(/[\u0000-\u001f]/g, "").slice(0, n);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": CSP_APP, ...SECURITY });
      return res.end(INDEX_HTML);
    }
    if (req.method === "GET" && (p === "/send" || p === "/send.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": CSP_SEND, ...SECURITY, "Cross-Origin-Opener-Policy": "same-origin-allow-popups" });
      return res.end(SEND_HTML);
    }
    if (req.method === "GET" && STATIC[p]) {
      res.writeHead(200, { "Content-Type": STATIC[p][0], "Cache-Control": "public, max-age=86400", ...SECURITY });
      return res.end(STATIC[p][1]);
    }
    if (req.method === "GET" && p === "/jsqr.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=86400", ...SECURITY });
      return res.end(JSQR);
    }

    // Reject cross-site POSTs to the scanner API (the sheet script sends no Origin header).
    if (req.method === "POST" && p.startsWith("/api/") && p !== "/api/sync" && req.headers.origin) {
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      if (req.headers.origin !== `https://${host}` && req.headers.origin !== `http://${host}`) return send(res, 403, { error: "Bad origin." });
    }
    if (p === "/healthz") return send(res, 200, { ok: true });

    // QR image for a pass: /qr/<USN>.<token>.png or .svg, optional ?size=256..2048 (default 1024).
    // Used by the sheet's QR column, the pass page's download button, and design templates.
    if (req.method === "GET" && p.startsWith("/qr/")) {
      const m = p.slice(4).match(/^([A-Za-z0-9]{1,20})\.([A-Za-z0-9_-]{16,64})\.(png|svg)$/);
      const code = m ? `FD26|${m[1]}|${m[2]}` : "";
      if (!code || !byHash.get(sha256(code))) return send(res, 404, { error: "Not found" });
      const size = Math.min(2048, Math.max(256, parseInt(url.searchParams.get("size"), 10) || 1024));
      const opts = { margin: 2, width: size, errorCorrectionLevel: "M" };
      const head = { "Cache-Control": "private, max-age=86400", "X-Robots-Tag": "noindex", ...SECURITY };
      if (m[3] === "svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml", ...head });
        return res.end(await QRCode.toString(code, { ...opts, type: "svg" }));
      }
      res.writeHead(200, { "Content-Type": "image/png", ...head });
      return res.end(await QRCode.toBuffer(code, { ...opts, type: "png" }));
    }

    // Full designed pass image: /pass/<USN>.<token>.png, ?w=600 for a small preview (default 1080).
    // Drawn on demand for every pass, so new registrations get theirs automatically.
    if (req.method === "GET" && p.startsWith("/pass/")) {
      const m = p.slice(6).match(/^([A-Za-z0-9]{1,20})\.([A-Za-z0-9_-]{16,64})\.png$/);
      const code = m ? `FD26|${m[1]}|${m[2]}` : "";
      const hash = code && sha256(code);
      const pass = hash && byHash.get(hash);
      if (!pass) return send(res, 404, { error: "Not found" });
      const w = url.searchParams.get("w") === "600" ? 600 : 1080;
      const png = passImage(hash, pass, code, w);
      const dl = url.searchParams.get("download") === "1" ? { "Content-Disposition": `attachment; filename="Freshers_Day_Pass_${pass.usn}.png"` } : {};
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length, "Cache-Control": "private, max-age=3600", "X-Robots-Tag": "noindex", ...dl, ...SECURITY });
      return res.end(png);
    }

    // Participant's own pass page: /p/<USN>.<token>
    if (req.method === "GET" && p.startsWith("/p/")) {
      const m = p.slice(3).match(/^([A-Za-z0-9]{1,20})\.([A-Za-z0-9_-]{16,64})$/);
      const code = m ? `FD26|${m[1]}|${m[2]}` : "";
      const pass = code && byHash.get(sha256(code));
      if (!pass) {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP_PASS, ...SECURITY });
        return res.end(passPage(null));
      }
      const svg = await QRCode.toString(code, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex", "Content-Security-Policy": CSP_PASS, ...SECURITY });
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      return res.end(passPage(pass, svg, `/qr/${m[1]}.${m[2]}.png`, `/pass/${m[1]}.${m[2]}.png`, `https://${host}`));
    }

    // Roster push from the Google Sheet script.
    if (req.method === "POST" && p === "/api/sync") {
      const key = String(req.headers["x-sync-key"] || "");
      const ok = SYNC_KEY && key.length === SYNC_KEY.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(SYNC_KEY));
      if (!ok) return send(res, 401, { error: "Bad sync key." });
      const body = await readJson(req, 2_000_000);
      const list = Array.isArray(body.passes) ? body.passes : [];
      const clean = [];
      const seen = new Set();
      const nextContacts = new Map();
      for (const x of list) {
        const hash = String(x.hash || "").toLowerCase();
        const usn = String(x.usn || "").toUpperCase();
        if (!/^[0-9a-f]{64}$/.test(hash) || !/^[A-Z0-9]{1,20}$/.test(usn) || seen.has(hash)) continue;
        seen.add(hash);
        clean.push({ hash, usn, name: String(x.name || "").trim().slice(0, 100) || usn, attending: x.attending !== false });
        // Optional extras for the Send page: only kept if the code really belongs to this pass.
        const code = String(x.code || "").trim(), m = code.match(CODE_RE);
        if (m && m[1].toUpperCase() === usn && sha256(code) === hash) {
          const regAt = Date.parse(x.regAt);
          nextContacts.set(usn, { token: m[2], phone: cleanPhone(x.phone), regAt: Number.isFinite(regAt) ? regAt : 0 });
        }
      }
      if (!clean.length) return send(res, 400, { error: "No valid passes in the request." });
      if (byHash.size >= 10 && clean.length < byHash.size * 0.5 && url.searchParams.get("force") !== "1") {
        console.warn(`Sync refused: would drop from ${byHash.size} to ${clean.length} passes`);
        return send(res, 409, { error: `Refusing to drop from ${byHash.size} to ${clean.length} passes. Add ?force=1 if this is intended.` });
      }
      await savePasses(clean);
      if (nextContacts.size) contacts = nextContacts;
      // Rows ticked by hand in the sheet count as sent, unless someone has already set them on the Send page.
      for (const u of Array.isArray(body.sheetSent) ? body.sheetSent : []) {
        const usn = String(u || "").toUpperCase();
        if (byUsn.has(usn) && !sends.has(usn)) await setSent(usn, true, "sheet");
      }
      console.log(`Sync: ${clean.length} passes (${clean.filter((x) => !x.attending).length} not attending), ${nextContacts.size} contacts`);
      const sent = {};
      for (const [usn, r] of sends) sent[usn] = r.sent;
      return send(res, 200, { ok: true, passes: clean.length, contacts: nextContacts.size, sent });
    }

    if (req.method === "POST" && p === "/api/login") {
      const ip = clientIp(req);
      if (limited(ip)) { console.warn(`Login blocked (rate limit) from ${ip}`); return send(res, 429, { error: "Too many tries. Wait 10 minutes." }); }
      const { pin } = await readJson(req);
      if (!pinOk(pin)) { recordFail(ip); console.warn(`Wrong PIN from ${ip}`); return send(res, 401, { error: "Wrong PIN." }); }
      console.log(`Login from ${ip}`);
      return send(res, 200, { ok: true }, {
        "Set-Cookie": `gate=${makeSession()}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}`,
      });
    }
    if (req.method === "POST" && p === "/api/logout") {
      return send(res, 200, { ok: true }, { "Set-Cookie": "gate=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0" });
    }

    if (p.startsWith("/api/")) {
      if (!validSession(cookie(req, "gate"))) return send(res, 401, { error: "login" });

      if (req.method === "GET" && p === "/api/sendlist") {
        const host = req.headers["x-forwarded-host"] || req.headers.host;
        const people = [];
        for (const pass of byUsn.values()) {
          const c = contacts.get(pass.usn), s = sends.get(pass.usn);
          const link = c ? `https://${host}/p/${pass.usn}.${c.token}` : "";
          people.push({ usn: pass.usn, name: pass.name, attending: pass.attending, phone: c ? c.phone : "", regAt: c ? c.regAt : 0,
            text: link ? waText(pass, link) : "", sent: !!(s && s.sent), sentAt: s && s.sent ? s.at : null, by: s ? s.by : "" });
        }
        return send(res, 200, { ready: contacts.size > 0, people });
      }
      if (req.method === "POST" && p === "/api/sent") {
        const { usn, sent, by } = await readJson(req);
        const u = String(usn || "").toUpperCase();
        if (!byUsn.has(u)) return send(res, 404, { error: "Unknown USN." });
        const rec = await setSent(u, sent !== false, clean(by) || "send page");
        console.log(`Marked ${u} ${rec.sent ? "sent" : "not sent"} (${rec.by})`);
        return send(res, 200, { ok: true, sent: rec.sent, at: rec.at });
      }
      if (req.method === "GET" && p === "/api/state") {
        return send(res, 200, { passes: [...byUsn.values()], checkins: await listCheckins() });
      }
      if (req.method === "POST" && p === "/api/scan") {
        const { code } = await readJson(req);
        const text = String(code || "").trim();
        if (!CODE_RE.test(text)) return send(res, 200, { result: "invalid" });
        const pass = byHash.get(sha256(text));
        if (!pass) { console.warn(`Fake pass scanned: ${text.split("|")[1]} (${clientIp(req)})`); return send(res, 200, { result: "fake" }); }
        const c = await getCheckin(pass.usn);
        return send(res, 200, { result: c ? "used" : "valid", pass, checkin: c });
      }
      if (req.method === "POST" && p === "/api/admit") {
        const b = await readJson(req);
        const pass = byUsn.get(String(b.usn || ""));
        if (!pass) return send(res, 404, { error: "Unknown USN." });
        const method = b.method === "manual" ? "manual" : "qr";
        const r = await admit(pass, method, clean(b.gate));
        console.log(`${r.ok ? "Admitted" : "Re-scan of used pass"}: ${pass.usn} (${method}, gate "${clean(b.gate)}", ${clientIp(req)})`);
        return send(res, 200, { result: r.ok ? "admitted" : "used", pass, checkin: r.checkin });
      }
      if (req.method === "POST" && p === "/api/undo") {
        const b = await readJson(req);
        await undo(String(b.usn || ""));
        console.log(`Check-in undone: ${String(b.usn || "").slice(0, 20)} (${clientIp(req)})`);
        return send(res, 200, { ok: true });
      }
    }
    send(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "Server error. Try again." });
  }
});

init()
  .then(() => server.listen(PORT, () => console.log(`Gate running on :${PORT}`)))
  .catch((e) => { console.error("Database setup failed:", e); process.exit(1); });
