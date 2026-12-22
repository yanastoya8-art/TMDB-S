import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const OUTPUT_DIR = resolve(process.cwd(), "public/language-reactor");
const SOURCE_URL = "https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es";
const API = "https://api-cdn.dioco.io";
const COUNTRY = "es";
const PAGE_SIZE = 100;
const MAX_PAGES = 60;
const HEADERS = {
  "user-agent": "Mozilla/5.0 (compatible; Eclipse-LanguageReactorSnapshot/1.0)",
  accept: "application/json",
  origin: "https://www.languagereactor.com",
  referer: SOURCE_URL,
  "content-type": "application/json"
};
const common = {
  userEmail: null,
  diocoToken: null,
  translationLang_G: "es",
  freq95: { min: 0, max: 100000 },
  lang_G: "es",
  filters: {
    mediaTab: "TAB_NETFLIX",
    searchText: "",
    genres: [],
    country: COUNTRY,
    sortBy: "default",
    type: "any",
    includeASR: "NO",
    decade: null,
    length: null,
    region: null
  },
  pinnedDiocoPlaylistIds: []
};

async function fetchDocs(media, offset) {
  const playlistId = media === "tv" ? "t_st_br_series_dubbed_es" : "t_st_br_films_dubbed_es";
  const payload = {
    ...common,
    selectedDiocoPlaylistId: playlistId,
    topic: null,
    diocoPlaylistId: playlistId,
    forceIncludeDiocoDocId: null,
    offset,
    limit: PAGE_SIZE
  };
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(API + "/base_media_getMediaDocs_6", {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000)
      });
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); }
      catch { throw new Error("Language Reactor returned non-JSON HTTP " + response.status + ": " + text.slice(0, 250)); }
      if (!response.ok || json.status !== "success") {
        throw new Error("Language Reactor " + media + " offset " + offset + " failed HTTP " + response.status + ": " + JSON.stringify(json).slice(0, 500));
      }
      const docs = json.data?.docs_metadata;
      if (!Array.isArray(docs)) throw new Error("Language Reactor response omitted docs_metadata for " + media + " offset " + offset);
      return docs;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 750 * (attempt + 1)));
    }
  }
  throw lastError || new Error("Language Reactor request failed");
}
function normalizeLanguage(value) {
  return String(value || "").trim().toLowerCase().replace(/_/g, "-").split("-")[0];
}
function flattenGenreLabels(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap(flattenGenreLabels);
  if (typeof value === "string" || typeof value === "number") return String(value).split(/[|,;/]/).map(x => x.trim()).filter(Boolean);
  if (typeof value === "object") {
    for (const key of ["name", "title", "label", "genre", "genreName", "name_G"]) {
      if (value[key] != null) return flattenGenreLabels(value[key]);
    }
  }
  return [];
}
function languageReactorGenreLabels(doc, info) {
  const candidates = [doc?.genres, doc?.genre, doc?.genreNames, doc?.categories, doc?.category, doc?.tags,
    info?.genres, info?.genre, info?.genreNames, info?.genre_G, info?.genreNames_G, info?.categories, info?.category, info?.tags];
  return [...new Set(candidates.flatMap(flattenGenreLabels).map(x => x.trim()).filter(Boolean))];
}
function toEntry(doc, media) {
  const info = doc?.info || {};
  const originalLanguage = normalizeLanguage(info.original_lang_G);
  const title = String(doc?.diocoDocName || "").trim();
  const netflixId = String(info.movieId || "").trim();
  const imdbId = String(info.imdbid || "").trim();
  const year = Number(doc?.publishDate?.year) || null;
  if (!title || !netflixId || !/^tt\d+$/.test(imdbId) || !year) return null;
  if (["en", "es"].includes(originalLanguage)) return null;
  if (!originalLanguage) return null;
  if (media === "tv" && info.type !== "series") return null;
  if (media === "movie" && info.type !== "movie") return null;
  return {
    title,
    englishTitle: String(info.englishTitle || "").trim() || null,
    netflixId,
    imdbId,
    original_language: originalLanguage,
    year,
    media,
    dubLanguage: "es",
    sourceType: "Netflix",
    sourceDocId: String(doc.diocoDocId || ""),
    languageReactorGenres: languageReactorGenreLabels(doc, info)
  };
}

await mkdir(OUTPUT_DIR, { recursive: true });
for (const media of ["tv", "movie"]) {
  const playlistId = media === "tv" ? "t_st_br_series_dubbed_es" : "t_st_br_films_dubbed_es";
  const allDocs = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const docs = await fetchDocs(media, offset);
    allDocs.push(...docs);
    console.log("Fetched", media, "offset", offset, "rows", docs.length);
    if (docs.length < PAGE_SIZE) break;
    if (page === MAX_PAGES - 1) throw new Error("Language Reactor " + media + " pagination exceeded " + MAX_PAGES + " pages.");
  }
  const byNetflixId = new Map();
  for (const doc of allDocs) {
    const entry = toEntry(doc, media);
    if (entry) byNetflixId.set(entry.netflixId, entry);
  }
  const entries = [...byNetflixId.values()];
  if (allDocs.length < 50 || entries.length < 1) {
    throw new Error("Language Reactor " + media + " catalogue is unexpectedly small: rows=" + allDocs.length + ", foreign Spanish-dub entries=" + entries.length);
  }
  const byLanguage = {};
  for (const entry of entries) byLanguage[entry.original_language] = (byLanguage[entry.original_language] || 0) + 1;
  const payload = {
    source: "Language Reactor Netflix Spanish-dubbed catalogue",
    sourceUrl: SOURCE_URL,
    cataloguePlaylistId: playlistId,
    country: COUNTRY.toUpperCase(),
    dubLanguage: "es",
    generatedAt: new Date().toISOString(),
    media,
    totalRows: allDocs.length,
    foreignDubbedCount: entries.length,
    byOriginalLanguage: byLanguage,
    entries
  };
  await writeFile(resolve(OUTPUT_DIR, "catalogue-" + media + ".json"), JSON.stringify(payload));
  console.log("Saved Language Reactor", media, "catalogue:", allDocs.length, "total rows;", entries.length, "foreign Spanish-dubbed titles;", JSON.stringify(byLanguage));
}
