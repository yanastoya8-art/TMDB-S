import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const API_KEY = process.env.TMDB_API_KEY;
if (!API_KEY) throw new Error("TMDB_API_KEY is required.");
const CATALOGUE_PATH = resolve(process.cwd(), "public/doramasflix/catalogue-tv.json");
const SERIESYONKIS_PATH = resolve(process.cwd(), "public/seriesyonkis/tmdb-map-tv.json");
const PREVIOUS_PATH = resolve(process.cwd(), "public/doramasflix/tmdb-map-tv.json");
const OUT = PREVIOUS_PATH;
const BASE = "https://api.themoviedb.org/3";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let requestGate = Promise.resolve();
let nextRequestAt = 0;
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
        throw new Error("TMDB HTTP " + response.status + ": " + body.slice(0, 300));
      }
      if (!response.ok) throw new Error("TMDB HTTP " + response.status + ": " + body.slice(0, 300));
      return JSON.parse(body);
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(Math.min(15000, 1000 * (2 ** attempt)));
    }
  }
  throw lastError;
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
function yearOf(value) {
  const year = Number(String(value || "").slice(0, 4));
  return Number.isFinite(year) ? year : 0;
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
const DORAMASFLIX_TMDB_TV_GENRES = {
  drama:18, fantasia:10765, fantasy:10765, "ciencia-ficcion":10765,
  misterio:9648, mystery:9648, animacion:16, animation:16,
  crimen:80, crime:80, accion:10759, action:10759, aventura:10759,
  adventure:10759, comedia:35, comedy:35, familia:10751, family:10751,
  kids:10762, war:10768, politics:10768, politica:10768,
  western:37, soap:10766, documentary:99, documental:99,
  news:10763, reality:10764, talk:10767
};
function sourceGenreIds(slugs) {
  return [...new Set((Array.isArray(slugs)?slugs:[]).map(value =>
    String(value||"").normalize("NFD").replace(/[\\u0300-\\u036f]/g,"")
      .trim().toLowerCase().replace(/[_\\s]+/g,"-")
  ).map(slug => DORAMASFLIX_TMDB_TV_GENRES[slug]).filter(Number.isInteger))];
}

const catalogue = JSON.parse(await readFile(CATALOGUE_PATH, "utf8"));
const seriesMap = JSON.parse(await readFile(SERIESYONKIS_PATH, "utf8"));
let previous = { entries: [] };
try { previous = JSON.parse(await readFile(PREVIOUS_PATH, "utf8")); } catch {}
const seriesYonkisIds = new Set((seriesMap.entries || []).map(x => String(x.id)));
const previousByKey = new Map((previous.entries || []).map(x => [x.key, x]));
const candidates = (catalogue.entries || []).filter(x => x.slug && x.year);
const mappedById = new Map();
const unmatched = [];
let reused = 0, searched = 0, skippedSeriesYonkis = 0;

for (const entry of candidates) {
  const key = entry.key || (entry.slug + ":" + entry.year);
  const old = previousByKey.get(key);
  if (old && old.id && !seriesYonkisIds.has(String(old.id))) {
    const existing = mappedById.get(String(old.id));
    if (existing) {
      existing.languages = [...new Set([...existing.languages, ...(entry.languages || [])])];
      existing.genreSlugs = [...new Set([...existing.genreSlugs, ...(entry.genreSlugs || [])])];
      existing.tagSlugs = [...new Set([...existing.tagSlugs, ...(entry.tagSlugs || [])])];
    } else {
      mappedById.set(String(old.id), {
        ...old,
        languages: [...new Set([...(old.languages || []), ...(entry.languages || [])])],
        genreSlugs: [...new Set([...(old.genreSlugs || []), ...(entry.genreSlugs || [])])],
        tagSlugs: [...new Set([...(old.tagSlugs || []), ...(entry.tagSlugs || [])])]
      });
    }
    reused++;
    continue;
  }

  const slugQuery = entry.slug.replace(/[-_]+/g, " ");
  const queries = [...new Set([slugQuery, entry.title].map(x => String(x || "").trim()).filter(Boolean))];
  const found = new Map();
  for (const query of queries) {
    const response = await tmdb("/search/tv", {
      query, first_air_date_year: entry.year, include_adult: "false", language: "en-US", page: 1
    });
    for (const result of response.results || []) found.set(String(result.id), result);
    if ([...found.values()].some(result =>
      [result.name, result.original_name].some(name => normalize(name) === normalize(slugQuery) || normalize(name) === normalize(entry.title))
    )) break;
  }
  searched++;
  const ranked = [...found.values()].map(result => {
    const names = [result.name, result.original_name].filter(Boolean).map(normalize);
    const score = Math.max(0, ...names.flatMap(name => [dice(name, normalize(slugQuery)), dice(name, normalize(entry.title))]));
    const delta = Math.abs(yearOf(result.first_air_date) - Number(entry.year));
    return { result, score, delta };
  }).filter(x => x.delta <= 1).sort((a, b) => b.score - a.score || a.delta - b.delta);

  let winner = ranked[0];
  if (!winner || winner.score < 0.88) {
    // TMDB alternative titles include Spanish titles that differ from the
    // DoramasFlix page slug. Use them only to resolve a high-confidence alias.
    const altCandidates = ranked.slice(0, 4);
    for (const candidate of altCandidates) {
      const alt = await tmdb("/tv/" + candidate.result.id + "/alternative_titles");
      const aliases = (alt.results || []).map(x => normalize(x.title)).filter(Boolean);
      const aliasScore = Math.max(0, ...aliases.map(name => Math.max(
        dice(name, normalize(slugQuery)), dice(name, normalize(entry.title))
      )));
      if (aliasScore > candidate.score) candidate.score = aliasScore;
    }
    ranked.sort((a, b) => b.score - a.score || a.delta - b.delta);
    winner = ranked[0];
  }
  if (!winner || winner.score < 0.88) {
    unmatched.push({ key, slug: entry.slug, title: entry.title, year: entry.year, languages: entry.languages || [], bestScore: winner?.score || 0 });
    continue;
  }
  if (seriesYonkisIds.has(String(winner.result.id))) {
    skippedSeriesYonkis++;
    continue;
  }
  const details = await tmdb("/tv/" + winner.result.id);
  if (Math.abs(yearOf(details.first_air_date) - Number(entry.year)) > 1) {
    unmatched.push({ key, slug: entry.slug, title: entry.title, year: entry.year, reason: "year_mismatch", tmdbId: details.id });
    continue;
  }
  const item = {
    key, slug: entry.slug, normalized: normalize(entry.title),
    sourceTitle: entry.title, sourceYear: entry.year,
    source: "DoramasFlix", languages: [...new Set(entry.languages || [])],
    genreSlugs: [...new Set(entry.genreSlugs || [])],
    tagSlugs: [...new Set(entry.tagSlugs || [])],
    id: Number(details.id),
    title: details.name || details.original_name || entry.title,
    original_title: details.original_name || details.name || entry.title,
    release_date: details.first_air_date || "",
    original_language: details.original_language || "",
    origin_country: details.origin_country || [],
    genre_ids: (details.genres || []).map(x => Number(x.id)).filter(Number.isFinite),
    source_genre_ids: sourceGenreIds(entry.genreSlugs),
    vote_average: Number(details.vote_average || 0),
    vote_count: Number(details.vote_count || 0),
    popularity: Number(details.popularity || 0),
    episode_run_time: details.episode_run_time || [],
    mappingConfidence: Number(winner.score.toFixed(3))
  };
  const existing = mappedById.get(String(item.id));
  if (existing) {
    existing.languages = [...new Set([...existing.languages, ...item.languages])];
    existing.genreSlugs = [...new Set([...existing.genreSlugs, ...item.genreSlugs])];
    existing.tagSlugs = [...new Set([...existing.tagSlugs, ...item.tagSlugs])];
  } else {
    mappedById.set(String(item.id), item);
  }
}
const entries = [...mappedById.values()].map(item => ({
  ...item,
  source_genre_ids: sourceGenreIds(item.genreSlugs)
})).sort((a, b) =>
  Number(b.popularity || 0) - Number(a.popularity || 0) || a.title.localeCompare(b.title));
const payload = {
  source: "DoramasFlix",
  generatedAt: new Date().toISOString(),
  catalogueGeneratedAt: catalogue.generatedAt || null,
  mappingVersion: 1,
  catalogueCount: candidates.length,
  mappedCount: entries.length,
  unmatchedCount: unmatched.length,
  skippedAlreadySeriesYonkis: skippedSeriesYonkis,
  reusedPreviousMappings: reused,
  searchedThisRun: searched,
  entries,
  unmatched
};
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(payload));
console.log("DoramasFlix TMDB map:", JSON.stringify({
  catalogue: candidates.length, mapped: entries.length, unmatched: unmatched.length,
  skippedAlreadySeriesYonkis: skippedSeriesYonkis, reused, searched
}));
if (!entries.some(x => String(x.id) === "270420")) {
  throw new Error("DoramasFlix's Latino fantasy filter did not map No Tail to Tell (TMDB 270420).");
}
