const base = "https://www.languagereactor.com";
const headers = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36", accept: "*/*", "accept-language": "es-ES,es;q=0.9,en;q=0.8" };
const files = ["assets/Media-B52fTgO3.js", "assets/MediaCatalogueTabsToolbar-CPFYS4VL.js", "assets/index-Cw-JtHxz.js"];
const patterns = ["base_media_getMediaDocs_6", "TAB_NETFLIX", "t_st_br_seriesSciFi_dubbed_es", "dubbed", "NETFLIX", "filters:", "originalLanguage", "GENERAL", "LEARNERS", "api.dioco.io", "function H(", "async function H("];
for (const path of files) {
  const url = new URL(path, base).toString();
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  const source = await response.text();
  console.log("FILE", JSON.stringify({ url, status: response.status, bytes: source.length }));
  for (const needle of patterns) {
    let cursor = 0, count = 0;
    while ((cursor = source.indexOf(needle, cursor)) >= 0 && count < 4) {
      console.log("CONTEXT", path, needle, source.slice(Math.max(0, cursor - 260), Math.min(source.length, cursor + 720)).replace(/\s+/g, " ").slice(0, 1000));
      cursor += needle.length;
      count++;
    }
  }
}
