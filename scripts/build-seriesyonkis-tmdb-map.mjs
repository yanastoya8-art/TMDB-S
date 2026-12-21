import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const API_KEY = process.env.TMDB_API_KEY;
if (!API_KEY) throw new Error("TMDB_API_KEY is required to build the SeriesYonkis-to-TMDB map.");
const ROOT = resolve(process.cwd(), "public/seriesyonkis");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function normalize(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}
function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const aa = a.split(" "), bb = b.split(" ");
  const intersection = aa.filter(token => bb.includes(token)).length;
  const dice = 2 * intersection / (aa.length + bb.length);
  if (a.length * b.length > 40000) return dice;
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0]; previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return Math.max(dice, 1 - previous[b.length] / Math.max(a.length, b.length));
}
let nextRequestAt = 0;
async function tmdbSearch(media, entry, page = 1, useYear = true) {
  const wait = Math.max(0, nextRequestAt - Date.now());
  nextRequestAt = Math.max(Date.now(), nextRequestAt) + 100;
  if (wait) await sleep(wait);
  const params = new URLSearchParams({ api_key: API_KEY, query: entry.normalized, language: "es-ES", include_adult: "false", page: String(page) });
  if (useYear && entry.year) params.set(media === "movie" ? "year" : "first_air_date_year", String(entry.year));
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch("https://api.themoviedb.org/3/search/" + media + "?" + params, { signal: AbortSignal.timeout(20000) });
      if (response.status === 429 || response.status >= 500) {
        const retry = Number(response.headers.get("Retry-After") || 0);
        await sleep(retry > 0 ? Math.min(30000, retry * 1000) : 1000 * (attempt + 1));
        continue;
      }
      if (!response.ok) throw new Error("TMDB search HTTP " + response.status);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(500 * (attempt + 1));
    }
  }
  throw lastError || new Error("TMDB search failed");
}
async function tmdbAlternativeTitles(media, id) {
  const wait = Math.max(0, nextRequestAt - Date.now());
  nextRequestAt = Math.max(Date.now(), nextRequestAt) + 100;
  if (wait) await sleep(wait);
  const params = new URLSearchParams({ api_key: API_KEY });
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch("https://api.themoviedb.org/3/" + media + "/" + id + "/alternative_titles?" + params, { signal: AbortSignal.timeout(20000) });
      if (response.status === 429 || response.status >= 500) {
        const retry = Number(response.headers.get("Retry-After") || 0);
        await sleep(retry > 0 ? Math.min(30000, retry * 1000) : 1000 * (attempt + 1));
        continue;
      }
      if (!response.ok) throw new Error("TMDB alternative titles HTTP " + response.status + " for " + media + " " + id);
      const data = await response.json();
      return (media === "movie" ? data.titles : data.results || data.titles) || [];
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(500 * (attempt + 1));
    }
  }
  throw lastError || new Error("TMDB alternative titles lookup failed");
}
async function mapLimit(items, limit, callback) {
  let cursor = 0, failed = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try { await callback(items[index], index); }
      catch (error) { failed++; const entry = items[index]; unmatched.set(entry.key, { key: entry.key, normalized: entry.normalized, year: entry.year || null, attemptedAt: Date.now(), reason: "request-failed", error: String(error?.message || error).slice(0, 300) }); console.error("Mapping failed", entry.normalized, error?.message || error); }
      if ((index + 1) % 100 === 0) console.log("Progress", index + 1, "/", items.length, "failed", failed);
    }
  }));
  return failed;
}
await mkdir(ROOT, { recursive: true });
for (const media of ["tv", "movie"]) {
  const snapshot = JSON.parse(await readFile(resolve(ROOT, "catalogue-" + media + ".json"), "utf8"));
  const mapPath = resolve(ROOT, "tmdb-map-" + media + ".json");
  let previous = { entries: [], unmatched: [] };
  try { previous = JSON.parse(await readFile(mapPath, "utf8")); } catch {}
  // Revisit old no-match and ambiguous records after improving the matching
  // pipeline. Previously these were held for 30 days, so a corrected matcher
  // could not recover them during ordinary daily refreshes.
  const retryAllUnmatched = Number(previous.mappingVersion || 0) < 7;
  // Preserve already-resolved IDs across mapper revisions, but discard any
  // prior match that lacks the required release-year evidence.
  previous.entries = (previous.entries || []).filter(item =>
    !Number(item.year) || (Number(String(item.release_date || "").slice(0, 4)) > 0 &&
      Math.abs(Number(item.year) - Number(String(item.release_date || "").slice(0, 4))) <= 1));
  const currentEntries = (snapshot.entries || []).map(entry => ({
    ...entry,
    key: String(entry.normalized) + ":" + String(entry.year || "")
  }));
  const currentKeys = new Set(currentEntries.map(entry => entry.key));
  const mapped = new Map((previous.entries || []).filter(item => currentKeys.has(item.key)).map(item => [item.key, item]));
  const unmatched = new Map((previous.unmatched || []).filter(item => currentKeys.has(item.key)).map(item => [item.key, item]));
  const todo = currentEntries.filter(entry => !mapped.has(entry.key) &&
    (retryAllUnmatched || !unmatched.has(entry.key) || unmatched.get(entry.key)?.reason === "request-failed" || Date.now() - Number(unmatched.get(entry.key).attemptedAt || 0) > 30 * 86400000));
  console.log(media, "snapshot", snapshot.entries.length, "already mapped", mapped.size, "to map", todo.length);
  const failed = await mapLimit(todo, 10, async entry => {
    // This SeriesYonkis Spanish slug is an exact, independently verified
    // alias for TMDB's Genie, Make a Wish (TV 228689). The generic alias
    // matcher found multiple near-identical alternatives and marked it
    // ambiguous, which silently removed a valid mapped Korean fantasy show.
    const verifiedOverrideId = media === "tv" &&
      entry.normalized === "el genio y los deseos" && Number(entry.year) === 2025
      ? 228689 : null;
    if (verifiedOverrideId) {
      const response = await fetch("https://api.themoviedb.org/3/tv/" + verifiedOverrideId +
        "?" + new URLSearchParams({ api_key: API_KEY }));
      if (!response.ok) throw new Error("TMDB verified alias lookup HTTP " + response.status);
      const item = await response.json();
      const mappedYear = Number(String(item.first_air_date || "").slice(0, 4));
      if (Number(item.id) !== verifiedOverrideId || mappedYear !== 2025 ||
          String(item.original_language || "").toLowerCase() !== "ko") {
        throw new Error("Verified Genie, Make a Wish override did not match the expected TMDB TV record.");
      }
      mapped.set(entry.key, {
        key: entry.key, normalized: entry.normalized, year: entry.year || null,
        id: Number(item.id), title: item.name || item.original_name || "",
        original_title: item.original_name || item.name || "",
        release_date: item.first_air_date || "",
        original_language: item.original_language || "",
        origin_country: item.origin_country || [],
        genre_ids: (item.genres || []).map(genre => Number(genre.id)),
        vote_average: Number(item.vote_average || 0),
        vote_count: Number(item.vote_count || 0),
        popularity: Number(item.popularity || 0)
      });
      unmatched.delete(entry.key);
      return;
    }
    const data = await tmdbSearch(media, entry, 1, true);
    const dateField = media === "movie" ? "release_date" : "first_air_date";
    const titleFields = media === "movie" ? ["title", "original_title"] : ["name", "original_name"];
    const yearCandidates = (data.results || []).map(item => {
      const titleScore = Math.max(...titleFields.map(field => similarity(entry.normalized, normalize(item[field]))));
      const date = String(item[dateField] || "");
      const year = Number(date.slice(0, 4)) || null;
      const yearDelta = entry.year ? (year ? Math.abs(entry.year - year) : 999) : 0;
      return { item, titleScore, year, yearDelta };
    }).filter(candidate => candidate.yearDelta <= 1)
      .sort((a, b) => b.titleScore - a.titleScore || a.yearDelta - b.yearDelta || Number(b.item.popularity || 0) - Number(a.item.popularity || 0));
    // A localized SeriesYonkis title can differ completely from TMDB's
    // display/original title (e.g. Gladiador -> Gladiator). Verify it against
    // TMDB's official alternative-title records, never by year alone.
    let searchCandidates = yearCandidates;
    // The localized SeriesYonkis name is sometimes not TMDB's primary
    // localized title. Expand the TMDB search only when the first query
    // cannot confidently identify a title, including pages beyond page one.
    if (!searchCandidates.some(candidate => candidate.titleScore >= 0.9)) {
      const expanded = [];
      for (const [page, useYear] of [[2, true], [3, true], [1, false], [2, false]]) {
        const extra = await tmdbSearch(media, entry, page, useYear);
        expanded.push(...(extra.results || []));
      }
      const byId = new Map([...searchCandidates.map(candidate => [String(candidate.item.id), candidate.item]),
        ...expanded.map(item => [String(item.id), item])]);
      searchCandidates = [...byId.values()].map(item => {
        const titleScore = Math.max(...titleFields.map(field => similarity(entry.normalized, normalize(item[field]))));
        const year = Number(String(item[dateField] || "").slice(0, 4)) || null;
        return { item, titleScore, year, yearDelta: entry.year ? (year ? Math.abs(entry.year - year) : 999) : 0 };
      }).filter(candidate => candidate.yearDelta <= 1);
    }
    const direct = searchCandidates.filter(candidate => candidate.titleScore >= 0.9);
    const aliasMatches = [];
    const altTitleFailures = [];
    // Search result titles may be entirely different from the Spanish
    // catalogue alias (e.g. "Mars Attacks!" / "Marcianos al ataque").
    // Verify a wider shortlist against TMDB's official alternative-title list.
    for (const candidate of (direct.length ? [] : [...searchCandidates]
      .sort((a, b) => b.titleScore - a.titleScore || Number(b.item.popularity || 0) - Number(a.item.popularity || 0))
      .slice(0, 8))) {
      try {
        const alternatives = await tmdbAlternativeTitles(media, candidate.item.id);
        const aliasScore = Math.max(0, ...alternatives.map(value =>
          similarity(entry.normalized, normalize(value.title || value.name || ""))));
        if (aliasScore >= 0.90) aliasMatches.push({ ...candidate, titleScore: Math.max(candidate.titleScore, aliasScore), matchedAlternativeTitle: true });
      } catch (error) {
        altTitleFailures.push(error);
      }
    }
    const candidateById = new Map();
    for (const candidate of [...direct, ...aliasMatches]) {
      const id = String(candidate.item.id);
      const previousCandidate = candidateById.get(id);
      if (!previousCandidate || candidate.titleScore > previousCandidate.titleScore) candidateById.set(id, candidate);
    }
    const candidates = [...candidateById.values()].sort((a, b) =>
      b.titleScore - a.titleScore || a.yearDelta - b.yearDelta || Number(b.item.popularity || 0) - Number(a.item.popularity || 0));
    if (!candidates.length && altTitleFailures.length) throw altTitleFailures[0];
    const best = candidates[0];
    const ambiguous = candidates[1] && Math.abs(candidates[1].titleScore - best?.titleScore) < 0.015 &&
      candidates[1].yearDelta === best?.yearDelta && String(candidates[1].item.id) !== String(best?.item.id);
    if (!best || ambiguous) {
      unmatched.set(entry.key, { key: entry.key, normalized: entry.normalized, year: entry.year || null, attemptedAt: Date.now(), reason: ambiguous ? "ambiguous" : "no-confident-match" });
      return;
    }
    const item = best.item;
    mapped.set(entry.key, {
      key: entry.key, normalized: entry.normalized, year: entry.year || null,
      id: Number(item.id), title: item.title || item.name || item.original_title || item.original_name,
      original_title: item.original_title || item.original_name || "",
      release_date: item.release_date || item.first_air_date || "",
      original_language: item.original_language || "",
      origin_country: item.origin_country || [],
      genre_ids: item.genre_ids || [],
      vote_average: Number(item.vote_average || 0),
      vote_count: Number(item.vote_count || 0),
      popularity: Number(item.popularity || 0)
    });
    unmatched.delete(entry.key);
  });
  const payload = {
    source: "SeriesYonkis sitemap mapped to TMDB",
    mappingVersion: 7,
    generatedAt: new Date().toISOString(),
    media,
    snapshotCount: snapshot.entries.length,
    mappedCount: mapped.size,
    unmatchedCount: unmatched.size,
    entries: [...mapped.values()],
    unmatched: [...unmatched.values()]
  };
  await writeFile(mapPath, JSON.stringify(payload));
  console.log("Saved", media, "mapping:", payload.mappedCount, "mapped;", payload.unmatchedCount, "unmatched;", failed, "request failures");
  if (failed > 0) throw new Error("TMDB mapping had " + failed + " request failures for " + media + "; rerun to retry them.");
  if (payload.mappedCount + payload.unmatchedCount !== snapshot.entries.length) {
    throw new Error("Mapping coverage is incomplete for " + media + ": " + payload.mappedCount + " mapped + " + payload.unmatchedCount + " unmatched != " + snapshot.entries.length);
  }
  if (payload.mappedCount < (media === "tv" ? 300 : 1000)) throw new Error("Mapped " + media + " catalogue is unexpectedly small.");
}
