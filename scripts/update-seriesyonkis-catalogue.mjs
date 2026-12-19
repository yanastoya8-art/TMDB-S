import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const OUTPUT_DIR = resolve(process.cwd(), "public/seriesyonkis");
const BASE = "https://seriesyonkis.cx";
const HEADERS = {
  accept: "application/xml,text/xml,text/plain",
  "user-agent": "Mozilla/5.0 (compatible; Eclipse-SeriesYonkisSnapshot/1.0)"
};
async function fetchText(url) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 500 * (2 ** attempt)));
    }
  }
  throw lastError;
}
function sitemapUrls(xml, media) {
  const prefix = media === "movie" ? "movies-sitemap" : "tvshows-sitemap";
  return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)]
    .map(match => {
      try {
        const url = new URL(match[1].trim());
        return url.hostname.replace(/^www\./i, "") === "seriesyonkis.cx" ? url.toString() : null;
      } catch { return null; }
    })
    .filter(Boolean)
    .filter(value => new RegExp("/" + prefix + "\\d*\\.xml$", "i").test(new URL(value).pathname));
}
function parseEntries(xml) {
  const entries = [];
  for (const match of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
    try {
      const url = new URL(match[1].trim());
      if (url.hostname.replace(/^www\./i, "") !== "seriesyonkis.cx") continue;
      const slug = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) || "");
      const yearMatch = slug.match(/-(19\d{2}|20\d{2})$/);
      const baseSlug = yearMatch ? slug.slice(0, -5) : slug;
      const normalized = baseSlug.replace(/-/g, " ").normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "").toLowerCase()
        .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
      if (normalized) entries.push({ normalized, year: yearMatch ? Number(yearMatch[1]) : null });
    } catch { /* Ignore malformed sitemap entries. */ }
  }
  return [...new Map(entries.map(entry => [entry.normalized + ":" + (entry.year || ""), entry])).values()];
}
async function mapLimit(items, limit, callback) {
  const output = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      output[index] = await callback(items[index]);
    }
  }));
  return output;
}
const indexXml = await fetchText(BASE + "/sitemap_index.xml");
for (const media of ["tv", "movie"]) {
  const urls = sitemapUrls(indexXml, media);
  if (!urls.length) throw new Error("No " + media + " sitemaps found in sitemap index");
  const pages = await mapLimit(urls, 8, fetchText);
  const entries = [...new Map(pages.flatMap(parseEntries)
    .map(entry => [entry.normalized + ":" + (entry.year || ""), entry])).values()];
  if (entries.length < (media === "tv" ? 500 : 1000)) throw new Error("Suspiciously small " + media + " snapshot: " + entries.length);
  const payload = { source: "SeriesYonkis public sitemap", generatedAt: new Date().toISOString(), media, count: entries.length, entries };
  const path = resolve(OUTPUT_DIR, "catalogue-" + media + ".json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(payload));
  console.log("Generated " + media + " snapshot: " + entries.length + " entries");
}
