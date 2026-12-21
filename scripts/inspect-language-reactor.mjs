const headers = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/131 Safari/537.36", accept: "application/json", origin: "https://www.languagereactor.com", referer: "https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es", "content-type": "application/json" };
const common = { userEmail: null, diocoToken: null, translationLang_G: "es", freq95: { min: 0, max: 100000 }, lang_G: "es", filters: { mediaTab: "TAB_NETFLIX", searchText: "", genres: [], country: "es", sortBy: "default", type: "any", includeASR: "NO", decade: null, length: null, region: null }, pinnedDiocoPlaylistIds: [] };
for (const [media, id] of [["tv", "t_st_br_series_dubbed_es"], ["movie", "t_st_br_films_dubbed_es"]]) {
  const response = await fetch("https://api-cdn.dioco.io/base_media_getMediaDocs_6", { method: "POST", headers, body: JSON.stringify({ ...common, selectedDiocoPlaylistId: id, topic: null, diocoPlaylistId: id, forceIncludeDiocoDocId: null, offset: 0, limit: 100 }) });
  const json = await response.json();
  const docs = json.data?.docs_metadata || [];
  const foreign = docs.filter(d => !["en", "es"].includes(String(d.info?.original_lang_G || "").toLowerCase()));
  console.log("STATS", JSON.stringify({ media, count: docs.length, foreign: foreign.length, imdb: docs.filter(d => /^tt\d+$/.test(d.info?.imdbid || "")).length, missingOriginalLanguage: docs.filter(d => !d.info?.original_lang_G).length, missingYear: docs.filter(d => !d.publishDate?.year).length, foreignSamples: foreign.slice(0, 8).map(d => ({ title: d.diocoDocName, id: d.info?.movieId, imdb: d.info?.imdbid, lang: d.info?.original_lang_G, year: d.publishDate?.year, type: d.info?.type })) }));
}
