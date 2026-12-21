const base = "https://www.languagereactor.com";
const headers = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36", accept: "*/*" };
const urls = ["assets/Media-B52fTgO3.js", "assets/index-D8m2yq_o.js"];
for (const path of urls) {
  const response = await fetch(new URL(path, base), { headers });
  const source = await response.text();
  console.log("FILE", path, source.length);
  const needles = ["base_media_getMediaDocs_6", "getMediaDocs", "ig(", ".currentDiocoPlaylistId", "diocoPlaylistId", "playlistId", "filters:", "mediaTab", "TAB_NETFLIX"];
  for (const needle of needles) {
    let cursor = 0, count = 0;
    while ((cursor = source.indexOf(needle, cursor)) >= 0 && count < 10) {
      console.log("HIT", path, needle, source.slice(Math.max(0, cursor - 500), Math.min(source.length, cursor + 900)).replace(/\s+/g, " ").slice(0, 1400));
      cursor += needle.length;
      count++;
    }
  }
}
