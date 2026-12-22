import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMappedBrowseResult } from "../tmdb-filter-worker.js";

test("normalizes SeriesYonkis TV details to the native TMDB browse shape", () => {
  const result = normalizeMappedBrowseResult({
    id: 70523,
    title: "Dark",
    original_title: "Dark",
    release_date: "2017-12-01",
    original_language: "de",
    origin_country: ["DE"],
    genre_ids: [18, 9648],
    seriesyonkisMapped: true
  }, {
    id: 70523,
    name: "Dark",
    original_name: "Dark",
    overview: "A family saga.",
    poster_path: "/poster.jpg",
    backdrop_path: "/backdrop.jpg",
    first_air_date: "2017-12-01",
    original_language: "de",
    origin_country: ["DE"],
    popularity: 123.4,
    vote_average: 8.4,
    vote_count: 9000,
    adult: false,
    genres: [{ id: 18, name: "Drama" }, { id: 9648, name: "Mystery" }],
    seasons: [{ id: 1, season_number: 1, episode_count: 10, air_date: "2017-12-01" }],
    episode_run_time: [50],
    content_ratings: { results: [] },
    production_companies: [{ id: 1, name: "Example" }]
  }, "tv");

  assert.equal(result.media_type, "tv");
  assert.equal(result.id, 70523);
  assert.equal(result.name, "Dark");
  assert.equal(result.original_name, "Dark");
  assert.deepEqual(result.genre_ids, [18, 9648]);
  assert.equal(result.seriesyonkisMapped, true);
  assert.equal("seasons" in result, false);
  assert.equal("episode_run_time" in result, false);
  assert.equal("content_ratings" in result, false);
  assert.equal("production_companies" in result, false);
});

test("normalizes DoramasFlix TV details to the native TMDB browse shape", () => {
  const result = normalizeMappedBrowseResult({
    id: 270420,
    title: "No Tail to Tell",
    original_title: "No Tail to Tell",
    release_date: "2025-01-01",
    original_language: "ko",
    origin_country: ["KR"],
    genre_ids: [18, 10765],
    doramasflixMapped: true
  }, {
    id: 270420,
    name: "No Tail to Tell",
    original_name: "Gwi-gong-jae",
    overview: "A fantasy drama.",
    poster_path: "/poster.jpg",
    backdrop_path: "/backdrop.jpg",
    first_air_date: "2025-01-01",
    original_language: "ko",
    origin_country: ["KR"],
    popularity: "45.2",
    vote_average: "8.1",
    vote_count: "10000",
    adult: false,
    genres: [{ id: 18 }, { id: 10765 }],
    seasons: [{ id: 1, season_number: 1, episode_count: 12 }],
    episode_run_time: [60],
    content_ratings: { results: [] }
  }, "tv");

  assert.equal(result.media_type, "tv");
  assert.equal(result.id, 270420);
  assert.equal(result.name, "No Tail to Tell");
  assert.equal(result.original_name, "Gwi-gong-jae");
  assert.equal(result.popularity, 45.2);
  assert.equal(result.vote_average, 8.1);
  assert.equal(result.vote_count, 10000);
  assert.deepEqual(result.genre_ids, [18, 10765]);
  assert.equal(result.doramasflixMapped, true);
  assert.equal("seasons" in result, false);
  assert.equal("episode_run_time" in result, false);
  assert.equal("content_ratings" in result, false);
});

test("normalizes mapped movie details to the native TMDB browse shape", () => {
  const result = normalizeMappedBrowseResult({
    id: 98, title: "Gladiator", original_title: "Gladiator",
    release_date: "2000-05-01", original_language: "en", origin_country: ["US"],
    genre_ids: [28, 18], seriesyonkisMapped: true
  }, {
    id: 98, title: "Gladiator", original_title: "Gladiator",
    overview: "A general seeks justice.", poster_path: "/poster.jpg",
    backdrop_path: "/backdrop.jpg", release_date: "2000-05-01",
    original_language: "en", origin_country: ["US"], popularity: 45.2,
    vote_average: 8.1, vote_count: 10000, adult: false,
    genres: [{ id: 28 }, { id: 18 }],
    belongs_to_collection: { id: 1, name: "Collection" }
  }, "movie");

  assert.equal(result.media_type, "movie");
  assert.equal(result.id, 98);
  assert.equal(result.title, "Gladiator");
  assert.equal(result.original_title, "Gladiator");
  assert.deepEqual(result.genre_ids, [28, 18]);
  assert.equal(result.seriesyonkisMapped, true);
  assert.equal("belongs_to_collection" in result, false);
});

test("uses valid snapshot fallbacks and drops malformed optional values", () => {
  const result = normalizeMappedBrowseResult({
    id: "123",
    title: "Mapped title",
    original_language: "ko",
    origin_country: ["KR"],
    genre_ids: [18, "invalid", -1],
    popularity: 12.5,
    vote_average: 7.2,
    vote_count: 50
  }, {
    id: 123,
    name: "Mapped title",
    popularity: -1,
    vote_average: 99,
    vote_count: -5,
    genres: [{ id: 18 }, { id: "bad" }, { id: -1 }],
    seasons: [{ id: "not-an-integer", season_number: "one" }]
  }, "tv");

  assert.equal(result.popularity, 12.5);
  assert.equal(result.vote_average, 7.2);
  assert.equal(result.vote_count, 50);
  assert.deepEqual(result.genre_ids, [18]);
  assert.equal("seasons" in result, false);
});

import { doramasFlixSourceGenreIds, expandFantasyGenreIds, languageReactorSourceGenreIds, mergeLanguageReactorGenreMetadata, preferredCertificationEntries, passesCertificationFloor } from "../tmdb-filter-worker.js";

test("uses DoramasFlix fantasy classification as mapped-title eligibility metadata", () => {
  for (const id of [278927, 240442]) {
    assert.deepEqual(doramasFlixSourceGenreIds({
      id, doramasflixMapped: true, genreSlugs: ["fantasia"]
    }), [10765]);
  }
});

test("does not apply DoramasFlix source genres to non-DoramasFlix rows", () => {
  assert.deepEqual(doramasFlixSourceGenreIds({
    id: 278927, seriesyonkisMapped: true, genreSlugs: ["fantasia"]
  }), []);
});

test("supports mixed source genres so excluded categories can still override includes", () => {
  assert.deepEqual(doramasFlixSourceGenreIds({
    doramasflixMapped: true, genreSlugs: ["fantasia", "drama"]
  }), [10765, 18]);
});

test("preserves TMDB genres and adds DoramasFlix source genres to browse rows", () => {
  const result = normalizeMappedBrowseResult({
    id: 278927, title: "The Unclouded Soul", original_language: "zh",
    genre_ids: [18], genreSlugs: ["fantasia"], doramasflixMapped: true
  }, {
    id: 278927, name: "The Unclouded Soul", original_language: "zh",
    genres: [{ id: 18 }]
  }, "tv");
  assert.deepEqual(result.genre_ids, [18, 10765]);
  assert.equal(result.doramasflixMapped, true);
});

test("uses explicit generated DoramasFlix source genre IDs even if slug metadata is not forwarded", () => {
  for (const id of [278927, 240442]) {
    const result = normalizeMappedBrowseResult({
      id, title: "Mapped fantasy", genre_ids: [18], source_genre_ids: [10765],
      doramasflixMapped: true
    }, { id, name: "Mapped fantasy", genres: [{ id: 18 }] }, "tv");
    assert.deepEqual(result.genre_ids, [18, 10765]);
  }
});

test("translates DoramasFlix fantasy slug to TMDB TV Fantasy genre", () => {
  assert.deepEqual(doramasFlixSourceGenreIds({
    doramasflixMapped: true, genreSlugs: ["fantasia"]
  }), [10765]);
});

test("preserves Language Reactor Spanish-dub provenance on normalized browse rows", () => {
  const result = normalizeMappedBrowseResult({
    id: 93405,
    title: "Squid Game",
    original_title: "Squid Game",
    release_date: "2021-09-17",
    original_language: "ko",
    origin_country: ["KR"],
    genre_ids: [18, 10765],
    languageReactorMapped: true
  }, {
    id: 93405,
    name: "Squid Game",
    original_name: "Ojingeo Geim",
    first_air_date: "2021-09-17",
    original_language: "ko",
    origin_country: ["KR"],
    genres: [{ id: 18 }, { id: 10765 }],
    popularity: 123,
    vote_average: 8
  }, "tv");

  assert.equal(result.media_type, "tv");
  assert.equal(result.id, 93405);
  assert.equal(result.languageReactorMapped, true);
  assert.equal(result.original_language, "ko");
  assert.deepEqual(result.genre_ids, [18, 10765]);
  assert.equal("seasons" in result, false);
});


test("uses Language Reactor mapped genres when TMDB detail genres are incomplete", () => {
  const item = {
    id: 93405,
    title: "Squid Game",
    original_language: "ko",
    genre_ids: [18, 10759, 9648],
    languageReactorMapped: true
  };
  assert.deepEqual(languageReactorSourceGenreIds(item), [18, 10759, 9648]);
  const result = normalizeMappedBrowseResult(item, {
    id: 93405,
    name: "Squid Game",
    original_language: "ko",
    genres: [{ id: 18 }]
  }, "tv");
  assert.deepEqual(result.genre_ids, [18, 10759, 9648]);
});

test("does not apply Language Reactor genres to titles from other sources", () => {
  assert.deepEqual(languageReactorSourceGenreIds({
    id: 93405, genre_ids: [18, 10759], seriesyonkisMapped: true
  }), []);
});

test("deduplicates and validates Language Reactor mapped genre IDs", () => {
  assert.deepEqual(languageReactorSourceGenreIds({
    languageReactorMapped: true,
    genre_ids: [18, "10759", 18, -1, "bad", 0]
  }), [18, 10759]);
});


test("prefers explicit Language Reactor source genre IDs over TMDB snapshot genres", () => {
  const item = {
    id: 93405,
    title: "Squid Game",
    genre_ids: [18],
    languageReactorGenreIds: [10759, 9648],
    languageReactorMapped: true
  };
  assert.deepEqual(languageReactorSourceGenreIds(item), [10759, 9648]);
  const result = normalizeMappedBrowseResult(item, {
    id: 93405, name: "Squid Game", genres: [{ id: 18 }]
  }, "tv");
  assert.deepEqual(result.genre_ids, [18, 10759, 9648]);
});


test("merges Language Reactor genres into a title already mapped by SeriesYonkis", () => {
  const merged = mergeLanguageReactorGenreMetadata({
    id: 93405, title: "Squid Game", seriesyonkisMapped: true,
    languageReactorMapped: false, genre_ids: [10759, 9648, 18]
  }, {
    id: 93405, languageReactorGenres: ["Action", "Crime", "Drama"],
    languageReactorGenreIds: [10759, 80, 18]
  });
  assert.equal(merged.seriesyonkisMapped, true);
  assert.equal(merged.languageReactorMapped, true);
  assert.deepEqual(merged.languageReactorGenres, ["Action", "Crime", "Drama"]);
  assert.deepEqual(languageReactorSourceGenreIds(merged), [10759, 80, 18]);
});


test("matches the Fantasy selection across TMDB TV and movie genre IDs", () => {
  assert.deepEqual(expandFantasyGenreIds("tv", ["14", "18"]), ["14", "18", "10765"]);
  assert.deepEqual(expandFantasyGenreIds("tv", ["10765"]), ["10765"]);
  assert.deepEqual(expandFantasyGenreIds("movie", ["10765", "18"]), ["10765", "18", "14", "878"]);
  assert.deepEqual(expandFantasyGenreIds("movie", ["14"]), ["14"]);
});

test("maps the separate movie Sci-Fi ID to the combined TV Sci-Fi & Fantasy genre", () => {
  assert.deepEqual(expandFantasyGenreIds("tv", ["878"]), ["878", "10765"]);
  assert.deepEqual(expandFantasyGenreIds("tv", ["14", "878"]), ["14", "878", "10765"]);
  assert.deepEqual(expandFantasyGenreIds("movie", ["10765"]), ["10765", "14", "878"]);
});

test("Language Reactor My Demon Fantasy classification matches the TV Fantasy filter", () => {
  const myDemon = {
    id: 218539,
    languageReactorMapped: true,
    languageReactorGenres: ["Comedy", "Drama", "Fantasy"],
    languageReactorGenreIds: [35, 18, 10765],
    genre_ids: [18, 35]
  };
  const selectedFantasy = expandFantasyGenreIds("tv", ["14"]);
  const selectedSciFi = expandFantasyGenreIds("tv", ["878"]);
  const selectedBoth = expandFantasyGenreIds("tv", ["14", "878"]);
  const sourceGenres = languageReactorSourceGenreIds(myDemon).map(String);
  assert.equal(selectedFantasy.some(id => sourceGenres.includes(id)), true);
  assert.equal(selectedSciFi.some(id => sourceGenres.includes(id)), true);
  assert.equal(selectedBoth.some(id => sourceGenres.includes(id)), true);
});


test("ignores unrated release entries when a recognized movie certification exists", () => {
  const details = { release_dates: { results: [
    { iso_3166_1: "US", release_dates: [
      { certification: "NR" }, { certification: "R" }, { certification: "" }
    ] }
  ] } };
  const entries = preferredCertificationEntries("movie", details, "US");
  assert.deepEqual(entries, ["R"]);
  assert.equal(passesCertificationFloor(entries, 13, 99, true), true);
});

test("falls back to the next market when the selected market has only unrated entries", () => {
  const details = { release_dates: { results: [
    { iso_3166_1: "US", release_dates: [{ certification: "NR" }] },
    { iso_3166_1: "ES", release_dates: [{ certification: "12" }] }
  ] } };
  assert.deepEqual(preferredCertificationEntries("movie", details, "US"), ["12"]);
});
