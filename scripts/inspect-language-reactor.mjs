const headers = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
  accept: "application/json",
  origin: "https://www.languagereactor.com",
  referer: "https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es",
  "content-type": "application/json"
};
const common = {
  userEmail: null, diocoToken: null, translationLang_G: "es",
  freq95: { min: 0, max: 100000 }, lang_G: "es",
  filters: { mediaTab: "TAB_NETFLIX", searchText: "", genres: [], country: null, sortBy: "default", type: "any", includeASR: "NO", decade: null, length: null, region: null },
  pinnedDiocoPlaylistIds: []
};
async function post(path, payload) {
  const response = await fetch("https://api-cdn.dioco.io" + path, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: response.status, json, text };
}
const playlists = await post("/base_media_getMediaPlaylists_5", { ...common, selectedDiocoPlaylistId: "t_st_br_seriesSciFi_dubbed_es" });
console.log("PLAYLISTS", JSON.stringify({ status: playlists.status, statusText: playlists.json?.status, error: playlists.json?.error, playlistIds: playlists.json?.data?.playlists?.map(x => x.diocoPlaylistId), roots: playlists.json?.data?.exploreIndex?.map(x => ({ key: x.key, learners: x.learners?.channelCount, general: x.general?.channelCount, categories: x.categories?.map(c => ({ key: c.key, general: c.general?.channelCount })) })) }).slice(0, 10000));
const ids = ["t_st_br_seriesSciFi_dubbed_es", "t_st_br_series_dubbed_es", "t_st_br_films_dubbed_es", "t_st_br_seriesCrime_dubbed_es", "t_st_br_filmCrime_dubbed_es"];
for (const id of ids) {
  const result = await post("/base_media_getMediaDocs_6", {
    ...common, selectedDiocoPlaylistId: id, topic: null, diocoPlaylistId: id,
    forceIncludeDiocoDocId: null, offset: 0, limit: 100
  });
  const docs = result.json?.data?.docs_metadata || [];
  console.log("DOCS", JSON.stringify({ id, status: result.status, responseStatus: result.json?.status, error: result.json?.error, keys: Object.keys(result.json?.data || {}), count: docs.length, first: docs.slice(0, 5).map(d => ({ name: d.diocoDocName, id: d.info?.movieId, type: d.info?.type, originalLanguage: d.info?.original_lang_G, year: d.publishDate?.year, docId: d.diocoDocId })), raw: docs.length ? undefined : result.text.slice(0, 1000) }));
}
