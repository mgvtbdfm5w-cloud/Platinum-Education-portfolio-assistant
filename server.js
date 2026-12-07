// Portfolio Assistant: small web server for Railway.
// Serves the app and forwards its AI requests to the Anthropic API, so the
// API key stays on the server and never reaches the browser.
// Nothing a consultant sends (student details, images) is stored or logged.

"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const API_BASE = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const QUICK_MODEL = process.env.ANTHROPIC_QUICK_MODEL || "claude-haiku-5-5";
const MAX_TOKENS = Number(process.env.MAX_TOKENS) || 8192;
const APP_PASSWORD = process.env.APP_PASSWORD || ""; // optional: turns on a team password when set
const PER_IP_LIMIT = Number(process.env.RATE_LIMIT_PER_IP) || 40; // AI requests per IP per hour
const GLOBAL_LIMIT = Number(process.env.RATE_LIMIT_GLOBAL) || 400; // AI requests per hour for the whole site
const MAX_BODY = 30 * 1024 * 1024;
const MAX_IMAGES = 12;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const PUBLIC_DIR = path.join(__dirname, "public");

const FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8", cache: "no-cache" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8", cache: "no-cache" },
  "/claude-shim.js": { file: "claude-shim.js", type: "text/javascript; charset=utf-8", cache: "no-cache" },
  "/pptxgen.bundle.js": { file: "pptxgen.bundle.js", type: "text/javascript; charset=utf-8", cache: "public, max-age=86400" }
};

// Load the static files once at start-up, injecting the runtime stand-in into the page.
const STATIC = {};
for (const [route, meta] of Object.entries(FILES)) {
  if (STATIC[meta.file]) continue;
  let body = fs.readFileSync(path.join(PUBLIC_DIR, meta.file), "utf8");
  if (meta.file === "index.html") {
    body = body.replace("<title>Portfolio Assistant</title>", '<title>Portfolio Assistant</title>\n<script src="claude-shim.js"></script>');
  }
  STATIC[meta.file] = Buffer.from(body, "utf8");
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join("; ")
};

function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({}, SECURITY_HEADERS, headers || {}));
  res.end(body);
}
function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
}

// ---- optional team password (HTTP Basic auth) ----
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function authorised(req) {
  if (!APP_PASSWORD) return true;
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
  const pass = decoded.slice(decoded.indexOf(":") + 1);
  return safeEqual(pass, APP_PASSWORD);
}

// ---- rate limits, kept in memory ----
const HOUR = 60 * 60 * 1000;
const hits = new Map(); // ip -> timestamps
let globalHits = [];
function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "unknown";
}
function allow(ip) {
  const now = Date.now();
  globalHits = globalHits.filter(t => now - t < HOUR);
  const mine = (hits.get(ip) || []).filter(t => now - t < HOUR);
  if (mine.length >= PER_IP_LIMIT || globalHits.length >= GLOBAL_LIMIT) {
    hits.set(ip, mine);
    return false;
  }
  mine.push(now);
  globalHits.push(now);
  hits.set(ip, mine);
  return true;
}
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) {
    const kept = list.filter(t => now - t < HOUR);
    if (kept.length) hits.set(ip, kept); else hits.delete(ip);
  }
}, 10 * 60 * 1000);
sweeper.unref();

// ---- request body ----
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Accept only the shapes the page sends: text turns, with images on the last user turn.
function cleanMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 40) return null;
  let images = 0;
  const out = [];
  for (const m of messages) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) return null;
    if (typeof m.content === "string") {
      if (!m.content.trim()) return null;
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content) || m.role !== "user") return null;
    const blocks = [];
    for (const b of m.content) {
      if (b && b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        blocks.push({ type: "text", text: b.text });
      } else if (b && b.type === "image" && b.source && b.source.type === "base64" &&
                 IMAGE_TYPES.has(b.source.media_type) && typeof b.source.data === "string" && /^[A-Za-z0-9+/=]+$/.test(b.source.data)) {
        if (++images > MAX_IMAGES) return null;
        blocks.push({ type: "image", source: { type: "base64", media_type: b.source.media_type, data: b.source.data } });
      } else {
        return null;
      }
    }
    if (!blocks.length) return null;
    out.push({ role: m.role, content: blocks });
  }
  if (out[0].role !== "user" || out[out.length - 1].role !== "user") return null;
  return out;
}

async function handleClaude(req, res) {
  if (req.headers["x-requested-with"] !== "portfolio-assistant") return sendJson(res, 403, { code: "not_granted", message: "Forbidden" });
  const origin = req.headers.origin;
  if (origin && origin !== `https://${req.headers.host}` && origin !== `http://${req.headers.host}`) {
    return sendJson(res, 403, { code: "not_granted", message: "Forbidden" });
  }
  if (!API_KEY) return sendJson(res, 503, { code: "sampling_disabled", message: "The AI key has not been set up yet." });
  if (!allow(clientIp(req))) return sendJson(res, 429, { code: "rate_limited", message: "Too many requests. Try again later." });

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (err) {
    if (err && err.status === 413) return sendJson(res, 413, { code: "prompt_too_large", message: "Too much data in one request." });
    return sendJson(res, 400, { code: "invalid_request", message: "Bad request" });
  }
  const messages = cleanMessages(payload && payload.messages);
  if (!messages) return sendJson(res, 400, { code: "invalid_request", message: "Bad request" });
  const model = payload.tier === "quick" ? QUICK_MODEL : MODEL;

  let upstream;
  try {
    upstream = await fetch(API_BASE + "/v1/messages", {
      method: "POST",
      headers: { "x-api-key": API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: MAX_TOKENS, messages }),
      signal: AbortSignal.timeout(240000)
    });
  } catch (err) {
    console.error("Anthropic request failed:", err && err.name);
    return sendJson(res, 502, { code: "upstream_error", message: "The AI service could not be reached." });
  }

  let data = null;
  try { data = await upstream.json(); } catch (err) { data = null; }
  if (!upstream.ok) {
    const type = data && data.error && data.error.type;
    const detail = String((data && data.error && data.error.message) || "").slice(0, 300);
    console.error("Anthropic error:", upstream.status, type || "", "-", detail, "- model:", model);
    if (/credit balance/i.test(detail)) {
      return sendJson(res, 402, { code: "sampling_disabled", message: "The Anthropic account has run out of credit. Ask an admin to add credit in the Claude Console." });
    }
    const code = upstream.status === 429 ? "rate_limited"
      : upstream.status === 413 || type === "request_too_large" ? "prompt_too_large"
      : upstream.status === 401 || upstream.status === 403 ? "sampling_disabled"
      : "upstream_error";
    return sendJson(res, upstream.status === 429 ? 429 : 502, { code, message: "The AI service returned an error." });
  }
  const text = (data && Array.isArray(data.content) ? data.content : [])
    .filter(b => b && b.type === "text").map(b => b.text).join("");
  if (data && data.stop_reason === "refusal") return sendJson(res, 422, { code: "refused", message: "The request was declined." });
  return sendJson(res, 200, { text, truncated: data && data.stop_reason === "max_tokens" });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/healthz") return send(res, 200, "ok", { "Content-Type": "text/plain", "Cache-Control": "no-store" });

    if (!authorised(req)) {
      return send(res, 401, "Password required", { "WWW-Authenticate": 'Basic realm="Portfolio Assistant", charset="UTF-8"', "Content-Type": "text/plain" });
    }

    if (url.pathname === "/api/claude") {
      if (req.method !== "POST") return sendJson(res, 405, { code: "invalid_request", message: "Use POST" });
      return await handleClaude(req, res);
    }

    const meta = FILES[url.pathname];
    if (!meta || (req.method !== "GET" && req.method !== "HEAD")) return send(res, 404, "Not found", { "Content-Type": "text/plain" });
    return send(res, 200, req.method === "HEAD" ? undefined : STATIC[meta.file], { "Content-Type": meta.type, "Cache-Control": meta.cache });
  } catch (err) {
    console.error("Server error:", err && err.message);
    if (!res.headersSent) sendJson(res, 500, { code: "upstream_error", message: "Server error" });
    else res.end();
  }
});

server.requestTimeout = 300000;
server.headersTimeout = 60000;
server.listen(PORT, () => {
  console.log(`Portfolio Assistant listening on port ${PORT}`);
  if (!API_KEY) console.warn("ANTHROPIC_API_KEY is not set: AI writing is off until it is added.");
  if (!APP_PASSWORD) console.warn("APP_PASSWORD is not set: the site is open to anyone with the address.");
});

function shutdown() { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); }
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
