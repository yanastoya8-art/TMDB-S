import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const BASE = "https://doramasflix.io";
const OUT = resolve(process.cwd(), "public/doramasflix/catalogue-tv.json");
const LANGUAGES = ["castellano", "latino"];
// Query each genre separately because DoramasFlix combines filters with AND.
// The app later unions these independent genre paths to preserve its OR
// semantics for selected genres. Documentary, reality and music are omitted
// here because Eclipse excludes those categories anyway.
const GENRES = [
  "drama", "romance", "comedia", "misterio", "fantasia", "ciencia-ficcion",
  "crimen", "accion", "aventura", "familia", "thriller", "politica",
  "terror", "war", "animacion", "kids", "western", "soap", "history"
];
const TAGS = ["seres-de-fantasia"];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}
async function fetchPage(url) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          accept: "text/html,application/xhtml+xml",
          "accept-language": "es-ES,es;q=0.9,en;q=0.7",
          "user-agent": "Mozilla/5.0 (compatible; Eclipse-DoramasFlixSnapshot/1.0)"
        },
        signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(Math.min(10000, 750 * (2 ** attempt)));
    }
  }
  throw lastError;
}
function parseArticles(html, language, genreSlug, tagSlug, sourceUrl) {
  const entries = [];
  for (const match of html.matchAll(/<article\b[\s\S]*?<\/article>/gi)) {
    const article = match[0];
    const href = article.match(/href=["'](\/doramas\/[^"'?#]+)["']/i)?.[1];
    const title = article.match(/aria-label=["']Ver\s+([^"']+)["']/i)?.[1]
      || article.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)?.[1]?.replace(/<[^>]*>/g, " ");
    const year = article.match(/class=["'][^"']*text-white\/70[^"']*["'][^>]*>(19\d{2}|20\d{2})<\/span>/i)?.[1]
      || article.match(/\b(19\d{2}|20\d{2})\b/)?.[1];
    if (!href || !title) continue;
    const slug = decodeURIComponent(href.split("/").filter(Boolean).at(-1) || "");
    if (!slug) continue;
    entries.push({
      key: slug + ":" + String(year || ""),
      slug,
      title: decodeHtml(title).replace(/\s+/g, " ").trim(),
      year: Number(year) || null,
      languages: [language],
      genreSlugs: genreSlug ? [genreSlug] : [],
      tagSlugs: tagSlug ? [tagSlug] : [],
      sourceUrl
    });
  }
  return entries;
}
async function mapLimit(items, limit, callback) {
  const output = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      output[index] = await callback(items[index]);
    }
  }));
  return output;
}
const tasks = [];
for (const language of LANGUAGES) {
  for (const genre of GENRES) {
    const url = new URL("/doramas", BASE);
    url.searchParams.set("bylanguages", language);
    url.searchParams.set("genreSlugs", genre);
    tasks.push({ language, genre, tag: null, url: url.toString() });
  }
  for (const tag of TAGS) {
    const url = new URL("/etiquetas/" + tag, BASE);
    url.searchParams.set("bylanguages", language);
    tasks.push({ language, genre: null, tag, url: url.toString() });
  }
}
// DoramasFlix paginates each language/genre combination. Fetch every
// available page instead of silently indexing only the first 24 titles.
// Stop on an empty page or a page that contributes no new dorama slugs;
// cap each path defensively so a broken pagination control cannot loop forever.
const MAX_PAGES_PER_PATH = 40;
const pages = await mapLimit(tasks, 4, async task => {
  const collected = new Map();
  for (let page = 1; page <= MAX_PAGES_PER_PATH; page++) {
    const url = new URL(task.url);
    if (page > 1) url.searchParams.set("page", String(page));
    const html = await fetchPage(url.toString());
    const entries = parseArticles(html, task.language, task.genre, task.tag, url.toString());
    let added = 0;
    for (const entry of entries) {
      const key = entry.slug + ":" + String(entry.year || "");
      if (!collected.has(key)) added++;
      collected.set(key, entry);
    }
    console.log("DoramasFlix", task.language, task.genre || ("tag:" + task.tag),
      "page", page, "titles", entries.length, "new", added);
    if (!entries.length || added === 0 || entries.length < 24) break;
    await sleep(150);
  }
  return [...collected.values()];
});
const byKey = new Map();
for (const entry of pages.flat()) {
  const previous = byKey.get(entry.key);
  if (!previous) {
    byKey.set(entry.key, { ...entry, languages: [...entry.languages], genreSlugs: [...entry.genreSlugs], tagSlugs: [...entry.tagSlugs], sourceUrls: [entry.sourceUrl] });
    continue;
  }
  previous.languages = [...new Set([...previous.languages, ...entry.languages])];
  previous.genreSlugs = [...new Set([...previous.genreSlugs, ...entry.genreSlugs])];
  previous.tagSlugs = [...new Set([...previous.tagSlugs, ...entry.tagSlugs])];
  previous.sourceUrls = [...new Set([...previous.sourceUrls, entry.sourceUrl])];
}
const entries = [...byKey.values()].sort((a, b) =>
  Number(b.year || 0) - Number(a.year || 0) || a.title.localeCompare(b.title, "es"));
if (entries.length < 20) throw new Error("DoramasFlix snapshot unexpectedly small: " + entries.length);
const payload = {
  source: "DoramasFlix dubbed-only language filters",
  generatedAt: new Date().toISOString(),
  languages: LANGUAGES,
  genres: GENRES,
  pagesFetched: tasks.length,
  snapshotCount: entries.length,
  entries
};
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(payload));
console.log("Saved DoramasFlix snapshot:", entries.length, "unique doramas from", tasks.length, "language/genre paths.");
