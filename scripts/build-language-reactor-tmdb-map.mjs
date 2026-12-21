import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const API_KEY = process.env.TMDB_API_KEY;
if (!API_KEY) throw new Error("TMDB_API_KEY is required to map Language Reactor titles.");
const ROOT = resolve(process.cwd(), "public/language-reactor");
const BASE = "https://api.themoviedb.org/3";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let requestGate = Promise.resolve();
let nextRequestAt = 0;

function normalizeLanguage(value) {
  const language = String(value || "").trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  return ({ iw: "he", in: "id", ji: "yi" })[language] || language;
}
function normalize(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}
function dice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = value => {
    const padded = " " + value + " ";
    const set = new Set();
    for (let i = 0; i < padded.length - 1; i++) set.add(padded.slice(i, i + 2));
    return set;
  };
  const aa = grams(a), bb = grams(b);
  let overlap = 0;
  for (const value of aa) if (bb.has(value)) overlap++;
  return (2 * overlap) / (aa.size + bb.size);
}
async function pace() {
  const prior = requestGate;
  let release;
  requestGate = new Promise(resolve => { release = resolve; });
  await prior;
  const wait = Math.max(0, nextRequestAt - Date.now());
  if (wait) await sleep(wait);
  nextRequestAt = Date.now() + 120;
  release();
}
async function tmdb(path, params = {}) {
  await pace();
  const url = new URL(BASE + path);
  url.searchParams.set("api_key", API_KEY);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
      const body = await response.text();
      if (response.status === 429 || response.status >= 500) {
        const error = new Error("TMDB HTTP " + response.status + ": " + body.slice(0, 300));
        error.retryable = true;
        throw error;
      }
      if (!response.ok) {
        const error = new Error("TMDB HTTP " + response.status + ": " + body.slice(0, 300));
        error.permanent = true;
        throw error;
      }
      return JSON.parse(body);
    } catch (error) {
      lastError = error;
      if (error?.permanent) throw error;
      if (attempt < 4) {
        const delay = error?.retryable ? Math.min(15000, 1000 * (2 ** attempt)) : 500 * (attempt + 1);
        await sleep(delay);
      }
    }
  }
  throw lastError || new Error("TMDB request failed");
}
const preflightSearch = await tmdb("/search/tv", { query: "Dark", first_air_date_year: 2017, language: "en-US", include_adult: "false", page: 1 });
const preflightDark = (preflightSearch.results || []).find(item => Number(item.id) === 70523);
if (!preflightDark) throw new Error("TMDB title-search preflight could not find Dark (TMDB TV 70523).");
const preflightExternalIds = await tmdb("/tv/70523/external_ids");
if (String(preflightExternalIds.imdb_id || "") !== "tt5753856") {
  throw new Error("TMDB external-ID preflight did not return the expected IMDb ID for Dark: " + JSON.stringify(preflightExternalIds));
}
console.log("TMDB_SEARCH_AND_EXTERNAL_IDS_PREFLIGHT", JSON.stringify({ tmdbId: preflightDark.id, imdbId: preflightExternalIds.imdb_id }));

async function searchTitles(media, entry, query, withYear = true) {
  const params = { query, language: "en-US", include_adult: "false", page: 1 };
  if (withYear && entry.year) params[media === "movie" ? "year" : "first_air_date_year"] = entry.year;
  const result = await tmdb("/search/" + media, params);
  return Array.isArray(result.results) ? result.results : [];
}
async function externalIds(media, id) {
  return tmdb("/" + media + "/" + id + "/external_ids");
}
function candidateScore(media, item, entry) {
  const titleFields = media === "movie" ? ["title", "original_title"] : ["name", "original_name"];
  const score = Math.max(0, ...titleFields.map(field => dice(normalize(entry.title), normalize(item[field]))),
    ...titleFields.map(field => dice(normalize(entry.englishTitle), normalize(item[field]))));
  const date = String(media === "tv" ? item.first_air_date : item.release_date || "").slice(0, 4);
  const year = Number(date) || null;
  const yearDelta = entry.year ? (year ? Math.abs(entry.year - year) : 999) : 0;
  const languageMatches = normalizeLanguage(item.original_language) === normalizeLanguage(entry.original_language);
  return { item, score, year, yearDelta, languageMatches };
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
async function mapEntry(media, entry) {
  const queries = [...new Set([entry.englishTitle, entry.title].map(value => String(value || "").trim()).filter(Boolean))];
  const candidatesById = new Map();
  const collect = results => {
    for (const item of results) {
      const candidate = candidateScore(media, item, entry);
      if (!candidate.languageMatches || candidate.yearDelta > 1 || candidate.score < 0.48) continue;
      const key = String(item.id);
      const previous = candidatesById.get(key);
      if (!previous || candidate.score > previous.score) candidatesById.set(key, candidate);
    }
  };
  for (const query of queries) collect(await searchTitles(media, entry, query, true));
  if (!candidatesById.size) {
    // Netflix's catalogue year can differ by one year from TMDB's first-air
    // date. Retry without a year constraint, then enforce the ±1-year match
    // locally before checking the exact IMDb external ID.
    for (const query of queries) collect(await searchTitles(media, entry, query, false));
  }
  const candidates = [...candidatesById.values()].sort((a, b) =>
    b.score - a.score || a.yearDelta - b.yearDelta || Number(b.item.popularity || 0) - Number(a.item.popularity || 0));
  for (const candidate of candidates.slice(0, 8)) {
    const ids = await externalIds(media, candidate.item.id);
    if (String(ids.imdb_id || "").toLowerCase() !== String(entry.imdbId || "").toLowerCase()) continue;
    const item = candidate.item;
    const date = media === "tv" ? (item.first_air_date || "") : (item.release_date || "");
    return {
      key: "netflix:" + entry.netflixId,
      normalized: normalize(entry.title),
      year: entry.year,
      id: Number(item.id),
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
    };
  }
  return null;
}

await mkdir(ROOT, { recursive: true });
for (const media of ["tv", "movie"]) {
  const snapshot = JSON.parse(await readFile(resolve(ROOT, "catalogue-" + media + ".json"), "utf8"));
  const mapped = new Map();
  const unmatched = [];
  const failures = [];
  await mapLimit(snapshot.entries || [], 8, async entry => {
    try {
      const item = await mapEntry(media, entry);
      if (!item) {
        unmatched.push({ netflixId: entry.netflixId, imdbId: entry.imdbId, title: entry.title, year: entry.year, reason: "no-exact-imdb-match-after-title-search" });
        return;
      }
      mapped.set(String(item.id), item);
    } catch (error) {
      if (failures.length < 5) console.error("Language Reactor TMDB mapping request failed", entry.imdbId, String(error?.message || error));
      failures.push({ imdbId: entry.imdbId, title: entry.title, error: String(error?.message || error).slice(0, 250) });
    }
  });
  const payload = {
    source: "Language Reactor Netflix Spanish-dubbed catalogue mapped by exact IMDb external ID",
    mappingVersion: 2,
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
  if (failures.length) console.log("Language Reactor TMDB request failure samples:", JSON.stringify(failures.slice(0, 8)));
  if (!payload.mappedCount) throw new Error("Language Reactor " + media + " produced no TMDB mappings.");
  if (failures.length) throw new Error("Language Reactor " + media + " mapping had " + failures.length + " transient TMDB request failures.");
}
