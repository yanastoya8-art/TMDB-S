const base = "https://www.languagereactor.com";
const headers = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36", accept: "application/json,text/plain,*/*", origin: base, referer: base + "/c/es/st/t_st_br_seriesSciFi_dubbed_es", "content-type": "application/json" };
const mediaResponse = await fetch(base + "/assets/Media-B52fTgO3.js");
const media = await mediaResponse.text();
for (const needle of ["function Zd(", "streamingExploreHomeByLang", "currentTabData", "base_media_getMediaDocs_6", "getMediaDocs"]) {
  const at = media.indexOf(needle);
  if (at >= 0) console.log("MEDIA_CONTEXT", needle, media.slice(Math.max(0, at - 500), Math.min(media.length, at + 2200)).replace(/\s+/g, " ").slice(0, 2800));
}
const mainResponse = await fetch(base + "/assets/index-D8m2yq_o.js");
const main = await mainResponse.text();
for (const needle of ['"/base_media_getMediaDocs_6"', "async function H(", "function H(", "const H="]) {
  const at = main.indexOf(needle);
  if (at >= 0) console.log("MAIN_CONTEXT", needle, main.slice(Math.max(0, at - 600), Math.min(main.length, at + 1500)).replace(/\s+/g, " ").slice(0, 2200));
}
const endpoint = "https://api.dioco.io/base_media_getMediaDocs_6";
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
    console.log("API_TEST", JSON.stringify({ status: response.status, payload, body: text.slice(0, 1400) }));
  } catch (error) { console.log("API_ERROR", String(error)); }
}
