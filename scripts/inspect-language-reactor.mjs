const target = "https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es";
const headers = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "es-ES,es;q=0.9,en;q=0.8"
};
const response = await fetch(target, { headers, redirect: "follow", signal: AbortSignal.timeout(30000) });
const html = await response.text();
console.log("PAGE", JSON.stringify({ status: response.status, url: response.url, bytes: html.length, type: response.headers.get("content-type") }));
console.log("TITLE", html.match(/<title[^>]*>([\\s\\S]*?)<\\/title>/i)?.[1]?.replace(/\\s+/g, " ").slice(0, 300) || "none");
const scripts = [...html.matchAll(/<script\\b[^>]*?(?:src=["']([^"']+)["'])?[^>]*>([\\s\\S]*?)<\\/script>/gi)];
console.log("SCRIPTS", scripts.length);
const inline = scripts.map(m => m[2] || "").filter(s => s.length > 100);
for (const [i, body] of inline.entries()) {
  const needles = ["t_st_br_seriesSciFi_dubbed_es", "dubbed", "netflix", "catalog", "api.dioco", "initialState", "__NEXT_DATA__", "__NUXT__"];
  for (const needle of needles) {
    const at = body.toLowerCase().indexOf(needle.toLowerCase());
    if (at >= 0) console.log("INLINE", i, needle, body.slice(Math.max(0, at - 180), Math.min(body.length, at + 420)).replace(/\\s+/g, " "));
  }
}
const jsUrls = scripts.map(m => m[1]).filter(Boolean).map(s => new URL(s, response.url).toString()).filter(u => new URL(u).origin === new URL(response.url).origin);
console.log("JS_URLS", jsUrls.slice(0, 20));
const patterns = [/api\\.dioco\\.io/ig, /api-cdn\\.dioco\\.io/ig, /https?:[^"'\\s]{0,180}/ig, /(?:fetch|axios|XMLHttpRequest)\\s*\\(/g, /graphql/ig, /dubbed/ig, /catalog/ig, /t_st_br_seriesSciFi_dubbed_es/ig];
for (const url of jsUrls.slice(0, 12)) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    const found = [];
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      const match = pattern.exec(text);
      if (match) found.push({ pattern: String(pattern), sample: text.slice(Math.max(0, match.index - 120), Math.min(text.length, match.index + 260)).replace(/\\s+/g, " ") });
    }
    if (found.length) console.log("BUNDLE", JSON.stringify({ url, status: r.status, bytes: text.length, found }).slice(0, 4500));
  } catch (error) { console.log("BUNDLE_ERROR", url, String(error).slice(0, 200)); }
}
console.log("HTML_MARKERS", JSON.stringify({
  route: html.includes("t_st_br_seriesSciFi_dubbed_es"),
  netflix: /netflix/i.test(html),
  dubbed: /dubbed/i.test(html),
  jsonLd: (html.match(/application\\/ld\\+json/gi) || []).length,
  titleLinks: (html.match(/<a\\b/gi) || []).length
}));
