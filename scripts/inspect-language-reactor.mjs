const headers = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36", accept: "application/json,text/plain,*/*", origin: "https://www.languagereactor.com", referer: "https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es", "content-type": "application/json" };
const endpoint = "https://api-cdn.dioco.io/base_media_getMediaDocs_6";
const payloads = [
  { lang_G: "es", mediaTab: "TAB_NETFLIX", diocoPlaylistId: "t_st_br_seriesSciFi_dubbed_es" },
  { lang_G: "es", mediaTab: "TAB_NETFLIX", diocoPlaylistId: "t_st_br_seriesSciFi_dubbed_es", filters: {} },
  { filters: { lang_G: "es", mediaTab: "TAB_NETFLIX", diocoPlaylistId: "t_st_br_seriesSciFi_dubbed_es" } },
  { lang_G: "es", diocoPlaylistId: "t_st_br_seriesSciFi_dubbed_es", page: 1 }
];
for (const payload of payloads) {
  try {
    const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
    const text = await response.text();
    console.log("API_TEST", JSON.stringify({ status: response.status, payload, body: text.slice(0, 2500) }));
  } catch (error) { console.log("API_ERROR", String(error)); }
}
