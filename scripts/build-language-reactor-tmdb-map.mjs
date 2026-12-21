import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const API_KEY = process.env.TMDB_API_KEY;
if (!API_KEY) throw new Error("TMDB_API_KEY is required to map Language Reactor titles.");
const ROOT = resolve(process.cwd(), "public/language-reactor");
const probeUrl = new URL("https://api.themoviedb.org/3/find/tt5753856");
probeUrl.searchParams.set("api_key", API_KEY);
probeUrl.searchParams.set("external_source", "imdb_id");
const probeResponse = await fetch(probeUrl, { signal: AbortSignal.timeout(20000) });
const probeText = await probeResponse.text();
console.log("TMDB_FIND_PREFLIGHT", JSON.stringify({ status: probeResponse.status, body: probeText.slice(0, 800) }));
if (!probeResponse.ok) throw new Error("TMDB IMDb lookup preflight failed with HTTP " + probeResponse.status + ": " + probeText.slice(0, 500));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function normalizeLanguage(value) {
  return String(value || "").trim().toLowerCase().replace(/_/g, "-").split("-")[0];
}
let nextRequestAt = 0;
async function tmdbFind(imdbId) {
  const wait = Math.max(0, nextRequestAt - Date.now());
  nextRequestAt = Math.max(Date.now(), nextRequestAt) + 100;
  if (wait) await sleep(wait);
  const url = new URL("https://api.themoviedb.org/3/find/" + encodeURIComponent(imdbId));
  url.searchParams.set("api_key", API_KEY);
  url.searchParams.set("external_source", "imdb_id");
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (response.status === 429 || response.status >= 500) {
        const retry = Number(response.headers.get("Retry-After") || 0);
        await sleep(retry > 0 ? Math.min(30000, retry * 1000) : 1000 * (attempt + 1));
        continue;
      }
      if (!response.ok) throw new Error("TMDB find HTTP " + response.status + " for " + imdbId);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(500 * (attempt + 1));
    }
  }
  throw lastError || new Error("TMDB IMDb lookup failed for " + imdbId);
}
async function mapLimit(items, limit, callback) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      await callback(items[index], index);
      if ((index + 1) % 50 === 0) console.log("Mapping progress", index + 1, "/", items.length);
    }
  }));
}
await mkdir(ROOT, { recursive: true });
for (const media of ["tv", "movie"]) {
  const snapshot = JSON.parse(await readFile(resolve(ROOT, "catalogue-" + media + ".json"), "utf8"));
  const mapped = new Map();
  const unmatched = [];
  const failures = [];
  await mapLimit(snapshot.entries || [], 8, async entry => {
    try {
      const data = await tmdbFind(entry.imdbId);
      const results = media === "tv" ? (data.tv_results || []) : (data.movie_results || []);
      const exact = results.filter(item => {
        const language = normalizeLanguage(item.original_language);
        const date = String((media === "tv" ? item.first_air_date : item.release_date) || "").slice(0, 4);
        const year = Number(date) || null;
        return language === normalizeLanguage(entry.original_language) &&
          (!entry.year || !year || Math.abs(year - entry.year) <= 1);
      });
      if (exact.length !== 1) {
        unmatched.push({ netflixId: entry.netflixId, imdbId: entry.imdbId, title: entry.title, year: entry.year, reason: exact.length ? "ambiguous-imdb-result" : "no-matching-tmdb-result" });
        return;
      }
      const item = exact[0];
      const id = Number(item.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        unmatched.push({ netflixId: entry.netflixId, imdbId: entry.imdbId, title: entry.title, year: entry.year, reason: "invalid-tmdb-id" });
        return;
      }
      const date = media === "tv" ? (item.first_air_date || "") : (item.release_date || "");
      mapped.set(String(id), {
        key: "netflix:" + entry.netflixId,
        normalized: String(entry.title || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(),
        year: entry.year,
        id,
        title: media === "tv" ? (item.name || item.original_name || entry.title) : (item.title || item.original_title || entry.title),
        original_title: media === "tv" ? (item.original_name || item.name || entry.title) : (item.original_title || item.title || entry.title),
        release_date: date,
        original_language: item.original_language || entry.original_language,
        origin_country: item.origin_country || [],
        genre_ids: Array.isArray(item.genre_ids) ? item.genre_ids : [],
        vote_average: Number(item.vote_average || 0),
        vote_count: Number(item.vote_count || 0),
        popularity: Number(item.popularity || 0),
        languageReactorMapped: true,
        netflixId: entry.netflixId,
        imdbId: entry.imdbId,
        sourceTitle: entry.title,
        sourceOriginalLanguage: entry.original_language,
        sourceCountry: "ES",
        dubLanguage: "es"
      });
    } catch (error) {
      if (failures.length < 5) console.error("Language Reactor TMDB mapping request failed", entry.imdbId, String(error?.message || error));
      failures.push({ imdbId: entry.imdbId, title: entry.title, error: String(error?.message || error).slice(0, 250) });
    }
  });
  const payload = {
    source: "Language Reactor Netflix Spanish-dubbed catalogue mapped by IMDb ID to TMDB",
    mappingVersion: 1,
    generatedAt: new Date().toISOString(),
    country: "ES",
    dubLanguage: "es",
    media,
    snapshotCount: snapshot.entries?.length || 0,
    mappedCount: mapped.size,
    unmatchedCount: unmatched.length,
    requestFailureCount: failures.length,
    entries: [...mapped.values()],
    unmatched,
    failures
  };
  await writeFile(resolve(ROOT, "tmdb-map-" + media + ".json"), JSON.stringify(payload));
  console.log("Saved Language Reactor", media, "TMDB map:", payload.mappedCount, "mapped;", payload.unmatchedCount, "unmatched;", payload.requestFailureCount, "request failures");
  if (!payload.mappedCount) throw new Error("Language Reactor " + media + " produced no TMDB mappings.");
  if (failures.length) throw new Error("Language Reactor " + media + " mapping had " + failures.length + " transient TMDB request failures.");
}
