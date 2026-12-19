import http from "node:http";
import { chromium } from "playwright";

const PORT = Number(process.env.PORT || 8080);
const HOST = "www1.repelishd.ws";
const MAX_URLS = 12;
const MAX_CONCURRENT_PAGES = 3;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();
let browserPromise;
let activePages = 0;
const waiters = [];

function acquireSlot() {
  if (activePages < MAX_CONCURRENT_PAGES) {
    activePages++;
    return Promise.resolve();
  }
  return new Promise(resolve => waiters.push(resolve));
}
function releaseSlot() {
  const next = waiters.shift();
  if (next) next();
  else activePages--;
}
async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({ headless: true }).catch(error => {
      browserPromise = undefined;
      throw error;
    });
  }
  return browserPromise;
}
function validateUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new Error("Invalid URL"); }
  if (url.protocol !== "https:" || url.hostname !== HOST || url.port) {
    throw new Error("Only HTTPS RepelisHD URLs are allowed");
  }
  if (!/^\/(explorar|ver-serie|ver-pelicula)(\/|$)/i.test(url.pathname)) {
    throw new Error("RepelisHD path is not allowed");
  }
  return url.toString();
}
async function readPage(url, includeLinks) {
  const key = url + (includeLinks ? "|links" : "");
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  await acquireSlot();
  try {
    const browser = await getBrowser();
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      locale: "es-ES"
    });
    const page = await context.newPage();
    try {
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
      if (!response || !response.ok()) {
        throw new Error("RepelisHD returned HTTP " + (response?.status() ?? "no response"));
      }
      await page.waitForTimeout(900);
      const html = await page.content();
      const links = includeLinks
        ? await page.locator("a[href]").evaluateAll(nodes => nodes.map(node => node.href).filter(Boolean))
        : [];
      const value = { url, text: html, links };
      cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
      return value;
    } finally {
      await context.close();
    }
  } finally {
    releaseSlot();
  }
}
function send(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(data));
}
const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return send(res, 200, { ok: true, service: "repelis-browser-relay", cachedPages: cache.size });
  }
  if (req.method !== "POST" || req.url !== "/fetch") {
    return send(res, 404, { error: "Not found" });
  }
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) return send(res, 413, { error: "Request too large" });
  }
  let body;
  try { body = JSON.parse(raw || "{}"); } catch { return send(res, 400, { error: "Invalid JSON" }); }
  if (!Array.isArray(body.urls) || body.urls.length < 1 || body.urls.length > MAX_URLS) {
    return send(res, 400, { error: "urls must contain 1-" + MAX_URLS + " entries" });
  }
  let urls;
  try { urls = body.urls.map(validateUrl); } catch (error) {
    return send(res, 400, { error: error.message });
  }
  const includeLinks = body.links === true;
  try {
    const results = await Promise.all(urls.map(url => readPage(url, includeLinks)));
    return send(res, 200, { results, errors: [] });
  } catch (error) {
    return send(res, 502, { results: [], errors: [{ error: error instanceof Error ? error.message : String(error) }] });
  }
});
server.listen(PORT, "0.0.0.0", () => {
  console.log("Repelis browser relay listening on " + PORT);
});
async function shutdown() {
  server.close();
  if (browserPromise) {
    try { (await browserPromise).close(); } catch {}
  }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
