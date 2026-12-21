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
async function getDocs(id, offset, country = null) {
  const payload = { ...common, filters: { ...common.filters, country }, selectedDiocoPlaylistId: id,
    topic: null, diocoPlaylistId: id, forceIncludeDiocoDocId: null, offset, limit: 100 };
  const response = await fetch("https://api-cdn.dioco.io/base_media_getMediaDocs_6", {
    method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000)
  });
  const json = await response.json();
  const data = json.data || {};
  const docs = data.docs_metadata || [];
  console.log("PAGE", JSON.stringify({ id, offset, country, http: response.status, status: json.status,
    count: docs.length, paginationApplied: data.paginationApplied, appliedCountry: data.appliedCountry_Netflix,
    first: docs.slice(0, 2).map(d => ({ name: d.diocoDocName, id: d.info?.movieId, type: d.info?.type, language: d.info?.original_lang_G })),
    last: docs.slice(-1).map(d => d.diocoDocName), error: json.error }));
}
for (const id of ["t_st_br_series_dubbed_es", "t_st_br_films_dubbed_es"]) {
  await getDocs(id, 0, null);
  await getDocs(id, 100, null);
  await getDocs(id, 0, "es");
}
