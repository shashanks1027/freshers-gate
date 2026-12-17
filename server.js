// Fresher's Day gate: verifies entry-pass QR codes and admits each pass once.
// Config (environment variables):
//   DATABASE_URL    Postgres connection string (check-ins are stored here)
//   GATE_PIN        PIN volunteers type to unlock the scanner
//   SESSION_SECRET  random string used to sign login cookies
//   PASSES_JSON     {"<sha256 of QR text>": {"name": "...", "usn": "..."}, ...}
// Participant data lives only in PASSES_JSON, never in this repository.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const PIN = process.env.GATE_PIN || "";
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const SESSION_HOURS = 18;

if (!PIN) console.warn("GATE_PIN is not set: nobody can log in.");

// ---- passes -------------------------------------------------------------
const byHash = new Map();
const byUsn = new Map();
try {
  const raw = JSON.parse(process.env.PASSES_JSON || "{}");
  for (const [hash, p] of Object.entries(raw)) {
    const pass = { name: String(p.name), usn: String(p.usn) };
    byHash.set(hash.toLowerCase(), pass);
    byUsn.set(pass.usn, pass);
  }
} catch (e) {
  console.error("PASSES_JSON is not valid JSON:", e.message);
}
console.log(`Loaded ${byHash.size} passes`);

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
  if (!pool) return console.warn("DATABASE_URL not set: using in-memory check-ins (testing only).");
  await pool.query(`CREATE TABLE IF NOT EXISTS checkins (
    usn TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    method TEXT NOT NULL,
    gate TEXT NOT NULL DEFAULT ''
  )`);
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
function sign(v) {
  return crypto.createHmac("sha256", SECRET).update(v).digest("base64url");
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

// Login rate limit: 8 tries per IP per 10 minutes.
const tries = new Map();
function limited(ip) {
  const now = Date.now();
  const t = (tries.get(ip) || []).filter((x) => now - x < 10 * 60e3);
  tries.set(ip, t);
  return t.length >= 8;
}

// ---- http -----------------------------------------------------------------
const INDEX = path.join(__dirname, "public", "index.html");
const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(self)",
};

function send(res, code, obj, extra = {}) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY, ...extra });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 10000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(d || "{}")); } catch { resolve({}); } });
  });
}
const clean = (s, n = 40) => String(s || "").replace(/[\u0000-\u001f]/g, "").slice(0, n);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", ...SECURITY });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (p === "/healthz") return send(res, 200, { ok: true });

    if (req.method === "POST" && p === "/api/login") {
      const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
      if (limited(ip)) return send(res, 429, { error: "Too many tries. Wait 10 minutes." });
      const { pin } = await readJson(req);
      if (!pinOk(pin)) { tries.get(ip).push(Date.now()); return send(res, 401, { error: "Wrong PIN." }); }
      return send(res, 200, { ok: true }, {
        "Set-Cookie": `gate=${makeSession()}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}`,
      });
    }
    if (req.method === "POST" && p === "/api/logout") {
      return send(res, 200, { ok: true }, { "Set-Cookie": "gate=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0" });
    }

    if (p.startsWith("/api/")) {
      if (!validSession(cookie(req, "gate"))) return send(res, 401, { error: "login" });

      if (req.method === "GET" && p === "/api/state") {
        return send(res, 200, { passes: [...byUsn.values()], checkins: await listCheckins() });
      }
      if (req.method === "POST" && p === "/api/scan") {
        const { code } = await readJson(req);
        const text = String(code || "").trim();
        if (!/^FD26\|\d+\|[A-Za-z0-9_-]{16,}$/.test(text)) return send(res, 200, { result: "invalid" });
        const pass = byHash.get(crypto.createHash("sha256").update(text).digest("hex"));
        if (!pass) return send(res, 200, { result: "fake" });
        const c = await getCheckin(pass.usn);
        return send(res, 200, { result: c ? "used" : "valid", pass, checkin: c });
      }
      if (req.method === "POST" && p === "/api/admit") {
        const b = await readJson(req);
        const pass = byUsn.get(String(b.usn || ""));
        if (!pass) return send(res, 404, { error: "Unknown USN." });
        const method = b.method === "manual" ? "manual" : "qr";
        const r = await admit(pass, method, clean(b.gate));
        return send(res, 200, { result: r.ok ? "admitted" : "used", pass, checkin: r.checkin });
      }
      if (req.method === "POST" && p === "/api/undo") {
        const b = await readJson(req);
        await undo(String(b.usn || ""));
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
