import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// Resolve source IMDb IDs through the deployed TMDB-S proxy, keeping API credentials in Cloudflare.

const TMDB_PROXY_URL = String(process.env.TMDB_PROXY_URL || "https://tmdb-proxy-s.yana-stoya8.workers.dev").replace(/\/$/, "");
if (!TMDB_PROXY_URL.startsWith("https://")) throw new Error("TMDB_PROXY_URL must be an HTTPS URL.");
const ROOT = resolve(process.cwd(), "public/language-reactor");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MANUAL_TMDB_ID_OVERRIDES = {
  // These Netflix titles have verified original-audio labels but TMDB's
  // original_language field is wrong or its find/search endpoints omit them.
  // Every override still validates exact TMDB title/year and IMDb ID when set.
  "tv:tt11564258": { id: 210195, originalLanguage: "sv" },  // The Playlist
  "tv:tt10075318": { id: 96348, originalLanguage: "tr", aliases: ["Atiye"] },    // The Gift / Atiye
  "tv:tt8726102": { id: 206903, originalLanguage: "th" },    // Thai Cave Rescue
  "movie:tt4882376": { id: 433247, originalLanguage: "km" }, // First They Killed My Father
  "movie:tt27654431": { id: 1337997, originalLanguage: "hi" }, // Anuja
  "movie:tt21432050": { id: 1023994, originalLanguage: "yo" }, // Aníkúlápó
  "movie:tt15374214": { id: 1005774, originalLanguage: "yo" }, // Elesin Oba
  "movie:tt31691318": { id: 1311550, originalLanguage: "yo" }, // House of Ga'a
  "movie:tt32615298": { id: 1310259, originalLanguage: "zu" }, // Lobola Man
  "movie:tt39354078": { id: 1618945, originalLanguage: "zu" }  // Yoh! Bestie
};

let requestGate = Promise.resolve();
let nextRequestAt = 0;

function normalizeLanguage(value) {
  const language = String(value || "").trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  return ({ iw: "he", in: "id", ji: "yi" })[language] || language;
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
async function tmdbFind(imdbId) {
  await pace();
  const url = new URL(TMDB_PROXY_URL + "/tmdb/find/" + encodeURIComponent(imdbId));
  url.searchParams.set("external_source", "imdb_id");
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
      const body = await response.text();
      if (response.status === 429 || response.status >= 500) {
        const error = new Error("TMDB find HTTP " + response.status + ": " + body.slice(0, 300));
        error.retryable = true;
        throw error;
      }
      if (!response.ok) {
        const error = new Error("TMDB find HTTP " + response.status + ": " + body.slice(0, 300));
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
  throw lastError || new Error("TMDB IMDb lookup failed for " + imdbId);
}
function normalizeTitle(value) {
  return String(value || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
async function tmdbSearch(media, query, year) {
  await pace();
  const url = new URL(TMDB_PROXY_URL + "/tmdb/search/" + media);
  url.searchParams.set("query", query);
  url.searchParams.set("language", "en-US");
  url.searchParams.set("include_adult", "false");
  url.searchParams.set("page", "1");
  if (year) url.searchParams.set(media === "movie" ? "year" : "first_air_date_year", String(year));
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
      const body = await response.text();
      if (response.status === 429 || response.status >= 500) {
        const error = new Error("TMDB title search HTTP " + response.status + ": " + body.slice(0, 300));
        error.retryable = true;
        throw error;
      }
      if (!response.ok) {
        const error = new Error("TMDB title search HTTP " + response.status + ": " + body.slice(0, 300));
        error.permanent = true;
        throw error;
      }
      const payload = JSON.parse(body);
      return Array.isArray(payload.results) ? payload.results : [];
    } catch (error) {
      lastError = error;
      if (error?.permanent) throw error;
      if (attempt < 4) await sleep(error?.retryable ? Math.min(15000, 1000 * (2 ** attempt)) : 500 * (attempt + 1));
    }
  }
  throw lastError || new Error("TMDB title search failed for " + query);
}
async function tmdbDetails(media, id) {
  await pace();
  const url = new URL(TMDB_PROXY_URL + "/tmdb/" + media + "/" + encodeURIComponent(id));
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
      const body = await response.text();
      if (response.status === 429 || response.status >= 500) {
        const error = new Error("TMDB details HTTP " + response.status + ": " + body.slice(0, 300));
        error.retryable = true;
        throw error;
      }
      if (!response.ok) {
        const error = new Error("TMDB details HTTP " + response.status + ": " + body.slice(0, 300));
        error.permanent = true;
        throw error;
      }
      return JSON.parse(body);
    } catch (error) {
      lastError = error;
      if (error?.permanent) throw error;
      if (attempt < 4) await sleep(error?.retryable ? Math.min(15000, 1000 * (2 ** attempt)) : 500 * (attempt + 1));
    }
  }
  throw lastError || new Error("TMDB detail lookup failed for " + id);
}
async function tmdbExternalIds(media, id) {
  await pace();
  const url = new URL(TMDB_PROXY_URL + "/tmdb/" + media + "/" + encodeURIComponent(id) + "/external_ids");
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
      const body = await response.text();
      if (response.status === 429 || response.status >= 500) {
        const error = new Error("TMDB external IDs HTTP " + response.status + ": " + body.slice(0, 300));
        error.retryable = true;
        throw error;
      }
      if (!response.ok) {
        const error = new Error("TMDB external IDs HTTP " + response.status + ": " + body.slice(0, 300));
        error.permanent = true;
        throw error;
      }
      return JSON.parse(body);
    } catch (error) {
      lastError = error;
      if (error?.permanent) throw error;
      if (attempt < 4) await sleep(error?.retryable ? Math.min(15000, 1000 * (2 ** attempt)) : 500 * (attempt + 1));
    }
  }
  throw lastError || new Error("TMDB external-ID lookup failed for " + id);
}
function languageReactorGenreIds(labels, media) {
  const tv = { action:10759, accion:10759, adventure:10759, aventura:10759, animation:16, animacion:16, comedy:35, comedia:35, crime:80, crimen:80, documentary:99, documental:99, drama:18, family:10751, familia:10751, kids:10762, mystery:9648, misterio:9648, news:10763, reality:10764, romance:10749, soap:10766, talk:10767, 'talk show':10767, 'sci fi':10765, 'science fiction':10765, 'science fiction and fantasy':10765, fantasy:10765, fantasia:10765, 'sci fi and fantasy':10765, 'sci fi fantasy':10765, western:37, 'war and politics':10768, 'guerra y politica':10768 };
  const movie = { action:28, accion:28, adventure:12, aventura:12, animation:16, animacion:16, comedy:35, comedia:35, crime:80, crimen:80, documentary:99, documental:99, drama:18, family:10751, familia:10751, fantasy:14, fantasia:14, history:36, historia:36, horror:27, terror:27, music:10402, musica:10402, mystery:9648, misterio:9648, romance:10749, 'science fiction':878, 'sci fi':878, thriller:53, suspenso:53, war:10752, guerra:10752, western:37 };
  const aliases = media === 'tv' ? tv : movie;
  const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
  return [...new Set((Array.isArray(labels) ? labels : []).map(normalize).map(label => aliases[label]).filter(Number.isInteger))];
}
async function findByExactTitle(media, entry) {
  const sourceTitles = [...new Set([entry.title, entry.englishTitle].map(normalizeTitle).filter(Boolean))];
  const candidates = new Map();
  for (const query of [...new Set([entry.title, entry.englishTitle].filter(value => typeof value === "string" && value.trim()))]) {
    const yearResults = await tmdbSearch(media, query, entry.year);
    const broadResults = entry.year ? await tmdbSearch(media, query, null) : [];
    const results = [...new Map([...yearResults, ...broadResults].map(item => [String(item.id), item])).values()];
    for (const item of results) {
      const date = String((media === "tv" ? item.first_air_date : item.release_date) || "").slice(0, 4);
      const year = Number(date) || null;
      const names = media === "tv"
        ? [item.name, item.original_name]
        : [item.title, item.original_title];
      const exactTitle = names.some(name => sourceTitles.includes(normalizeTitle(name)));
      if (!exactTitle || (entry.year && (!year || Math.abs(year - entry.year) > 1))) continue;
      candidates.set(String(item.id), item);
    }
  }
  const detailedCandidates = [];
  for (const candidate of candidates.values()) {
    const details = await tmdbDetails(media, candidate.id);
    const language = normalizeLanguage(details.original_language);
    const date = String((media === "tv" ? details.first_air_date : details.release_date) || "").slice(0, 4);
    const year = Number(date) || null;
    const names = media === "tv"
      ? [details.name, details.original_name]
      : [details.title, details.original_title];
    const exactTitle = names.some(name => sourceTitles.includes(normalizeTitle(name)));
    if (!exactTitle || !language || ["en", "es"].includes(language) ||
        (entry.year && (!year || Math.abs(year - entry.year) > 1))) continue;
    detailedCandidates.push({ details, language });
  }
  const sourceLanguage = normalizeLanguage(entry.original_language);
  const preferred = detailedCandidates.filter(candidate => candidate.language === sourceLanguage);
  const pool = preferred.length ? preferred : detailedCandidates;
  if (pool.length !== 1) return null;
  const item = pool[0].details;
  const external = await tmdbExternalIds(media, item.id);
  const returnedImdb = String(external.imdb_id || "").toLowerCase();
  const sourceImdb = String(entry.imdbId || "").toLowerCase();
  const mappingMethod = returnedImdb === sourceImdb
    ? "title+imdb-confirmed"
    : returnedImdb ? "exact-title-year-tmdb-language-imdb-conflict" : "exact-title-year-tmdb-language";
  return { item, mappingMethod };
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

const preflight = await tmdbFind("tt5753856");
if (!(preflight.tv_results || []).some(item => Number(item.id) === 70523)) {
  throw new Error("TMDB IMDb-find preflight could not resolve Dark (tt5753856) to TV 70523: " + JSON.stringify(preflight).slice(0, 800));
}
console.log("TMDB_FIND_PREFLIGHT", JSON.stringify({ imdbId: "tt5753856", tmdbTvId: 70523 }));

await mkdir(ROOT, { recursive: true });
for (const media of ["tv", "movie"]) {
  const snapshot = JSON.parse(await readFile(resolve(ROOT, "catalogue-" + media + ".json"), "utf8"));
  const mapped = new Map();
  const unmatched = [];
  const failures = [];
  await mapLimit(snapshot.entries || [], 8, async entry => {
    try {
      const manualOverride = MANUAL_TMDB_ID_OVERRIDES[media + ":" + String(entry.imdbId || "").toLowerCase()];
      let item = null;
      let mappingMethod = null;
      if (manualOverride) {
        const details = await tmdbDetails(media, manualOverride.id);
        const names = media === "tv" ? [details.name, details.original_name] : [details.title, details.original_title];
        const overrideTitles = [entry.title, ...(manualOverride.aliases || [])].map(normalizeTitle);
        const exactTitle = names.some(name => overrideTitles.includes(normalizeTitle(name)));
        const date = String((media === "tv" ? details.first_air_date : details.release_date) || "").slice(0, 4);
        const year = Number(date) || null;
        const detailLanguage = normalizeLanguage(details.original_language);
        const verifiedLanguage = normalizeLanguage(manualOverride.originalLanguage);
        if (!exactTitle || !verifiedLanguage || ["en", "es"].includes(verifiedLanguage) ||
            (entry.year && (!year || Math.abs(year - entry.year) > 1))) {
          throw new Error("Manual TMDB ID override failed exact title/year/source-language validation for " + entry.title +
            ": " + JSON.stringify({id:manualOverride.id,name:details.name||details.title,year,detailLanguage,verifiedLanguage}));
        }
        const external = await tmdbExternalIds(media, manualOverride.id);
        const returnedImdb = String(external.imdb_id || "").toLowerCase();
        const sourceImdb = String(entry.imdbId || "").toLowerCase();
        if (returnedImdb && returnedImdb !== sourceImdb) {
          throw new Error("Manual TMDB ID override IMDb cross-check failed for " + entry.title);
        }
        // The Netflix source explicitly marks Swedish original audio; TMDB's
        // language field is incorrect for this verified title.
        item = { ...details, original_language: verifiedLanguage };
        mappingMethod = detailLanguage === verifiedLanguage ? "verified-manual-tmdb-id" : "verified-netflix-language-override";
      } else {
        const data = await tmdbFind(entry.imdbId);
        const results = media === "tv" ? (data.tv_results || []) : (data.movie_results || []);
        const exact = results.filter(item => {
          const language = normalizeLanguage(item.original_language);
          const date = String((media === "tv" ? item.first_air_date : item.release_date) || "").slice(0, 4);
          const year = Number(date) || null;
          return language === normalizeLanguage(entry.original_language) &&
            (!entry.year || !year || Math.abs(year - entry.year) <= 1);
        });
        item = exact.length === 1 ? exact[0] : null;
        mappingMethod = item ? "imdb-find" : null;
        if (!item) {
          const fallback = await findByExactTitle(media, entry);
          if (!fallback) {
            unmatched.push({ netflixId: entry.netflixId, imdbId: entry.imdbId, title: entry.title, year: entry.year,
              reason: exact.length ? "ambiguous-imdb-result-and-title-fallback" : "no-matching-imdb-or-exact-title-result" });
            return;
          }
          item = fallback.item;
          mappingMethod = fallback.mappingMethod;
        }
      }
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
        origin_country: item.origin_country || (Array.isArray(item.production_countries) ? item.production_countries.map(country => country.iso_3166_1).filter(Boolean) : []),
        genre_ids: Array.isArray(item.genre_ids) ? item.genre_ids : (Array.isArray(item.genres) ? item.genres.map(genre => Number(genre.id)).filter(Number.isFinite) : []),
        languageReactorGenres: Array.isArray(entry.languageReactorGenres) ? entry.languageReactorGenres : [],
        languageReactorGenreIds: languageReactorGenreIds(entry.languageReactorGenres, media),
        vote_average: Number(item.vote_average || 0),
        vote_count: Number(item.vote_count || 0),
        popularity: Number(item.popularity || 0),
        languageReactorMapped: true,
        mappingMethod,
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
  const mappingMethodCounts = [...mapped.values()].reduce((counts, item) => {
    counts[item.mappingMethod || "imdb-find"] = (counts[item.mappingMethod || "imdb-find"] || 0) + 1;
    return counts;
  }, {});
  const payload = {
    source: "Language Reactor Netflix Spanish-dubbed catalogue mapped by IMDb ID or exact title/year with TMDB detail-language verification",
    mappingVersion: 11,
    mappingMethodCounts,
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
