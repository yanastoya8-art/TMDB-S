const target = "https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es";
const headers = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "es-ES,es;q=0.9,en;q=0.8"
};
const response = await fetch(target, { headers, redirect: "follow", signal: AbortSignal.timeout(30000) });
const html = await response.text();
console.log("PAGE", JSON.stringify({ status: response.status, url: response.url, bytes: html.length }));
const mainUrl = [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi)]
  .map(match => new URL(match[1], response.url).toString())
  .find(url => new URL(url).origin === new URL(response.url).origin);
if (!mainUrl) throw new Error("Language Reactor main bundle not found");
const mainResponse = await fetch(mainUrl, { headers, signal: AbortSignal.timeout(30000) });
const main = await mainResponse.text();
console.log("MAIN", JSON.stringify({ status: mainResponse.status, url: mainUrl, bytes: main.length }));
const chunkNames = [...new Set([...main.matchAll(/["']((?:assets\/)?[^"' ]+\.js)["']/g)]
  .map(match => match[1]).filter(name => /(?:Media|Catalogue|Netflix|Home|Page|Video|Search|Filter)/i.test(name)))];
console.log("CHUNKS", chunkNames.slice(0, 100));
const needles = ["t_st_br_seriesSciFi_dubbed_es", "dubbed", "netflix", "catalog", "audio", "Netflix", "getMedia", "mediaCatalogue", "MediaCatalogue", "searchMedia"];
for (const [label, source] of [["MAIN", main]]) {
  for (const needle of needles) {
    const at = source.indexOf(needle);
    if (at >= 0) console.log("MATCH", label, needle, source.slice(Math.max(0, at - 240), Math.min(source.length, at + 620)).replace(/\s+/g, " ").slice(0, 900));
  }
}
const urls = chunkNames.slice(0, 80).map(name => new URL(name.startsWith("/") ? name : "/" + name, response.url).toString());
const patterns = [/api\.dioco\.io/ig, /api-cdn\.dioco\.io/ig, /dubbed/ig, /catalog/ig, /Netflix/ig, /audio/ig, /request\.path/ig, /\.post\(/g, /\.get\(/g];
for (const url of urls) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    const text = await r.text();
    const found = [];
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match, count = 0;
      while ((match = pattern.exec(text)) && count < 2) {
        found.push({ pattern: String(pattern), sample: text.slice(Math.max(0, match.index - 160), Math.min(text.length, match.index + 420)).replace(/\s+/g, " ").slice(0, 620) });
        count++;
      }
    }
    if (found.length) console.log("CHUNK", JSON.stringify({ url, status: r.status, bytes: text.length, found }).slice(0, 5000));
  } catch (error) { console.log("CHUNK_ERROR", url, String(error).slice(0, 120)); }
}
