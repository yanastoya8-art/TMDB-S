# TMDB Edge Proxy

https://tmdb-proxy-s.yana-stoya8.workers.dev/?utm_source=chatgpt.com

### Eclipse discovery parameters

Both discovery endpoints accept:
- `page`, `sort_by`
- `yearFrom` (defaults to 1994), `yearTo`
- `minRating` (defaults to 6; ignored when `upcoming=1`), `minVotes`
- `minRuntime` (defaults to 20 minutes)
- `genreInclude`, `genreExclude`: comma-separated genre names (for example `Action,Adventure`); included genres use OR logic. Names are mapped to TMDB genre IDs internally.
- `languageInclude`, `languageExclude`: ISO-639-1 language codes. These are independent from production-country filters.
- `countryInclude`, `countryExclude`: ISO-3166-1 country codes.
- Production provenance is always checked against TMDB title details: titles must have at least one named production company with a valid TMDB company ID. Missing, unknown, and explicitly unofficial/fan-made company labels are rejected. No company IDs or allowlist need to be supplied by the client.
- `certificationCountry` (defaults to US), `minAgeRating`, minimum certification floor (defaults to TV-14 for TV and PG-13 for movies), optional override `certificationGte`
- `excludeCategories`: comma-separated names among `documentary,news,reality,talk,musical`
- `upcoming=1`: skips language and vote-rating restrictions and prioritizes future release/air dates. Age certification and all other filters remain active.

Example:
```bash
curl 'https://YOUR-WORKER.workers.dev/api/eclipse/movies?genreInclude=28|12&languageInclude=en,es&countryInclude=US,GB&minRating=6&yearFrom=1994'
```

Genre include is deliberately OR-based: a title may match any selected include genre. The browser tester accepts genre words and the Worker maps them to TMDB IDs. Language and country are separate dimensions: language uses `original_language` (defaults to English or Spanish); country uses production origin. Production eligibility is fail-closed: a title must have a TMDB details record containing at least one production company with a non-empty name and valid numeric company ID; missing provenance and company labels explicitly indicating unknown, unofficial, or fan-made production are rejected.


### Spanish-dub eligibility via Seriesly

For both `/api/eclipse/tv` and `/api/eclipse/movies`, titles whose TMDB
`original_language` is English (`en`) or Spanish (`es`) continue through the
normal language preference rules. Titles with any other original language must
also have a matching Seriesly title page to be returned:

- TV: `https://seriesly.online/serie/{TMDB_ID}`
- Movie: `https://seriesly.online/pelicula/{TMDB_ID}`

A matching Seriesly title page is treated as Spanish-dubbed (Latino or
Castellano), per the Eclipse integration rule. The check is metadata-only: it
validates the Seriesly canonical title URL and page heading and never reads
player, embed, or stream links. A failed lookup or unavailable Seriesly page
fails closed for non-English/non-Spanish originals. Results are cached in
memory for six hours (failed lookups for five minutes), with at most six
concurrent lookups. The normal TMDB year, rating, runtime, genre, country,
production, and certification filters still run before this additional gate.

### Browser filter tester

Open the tester at the root of your deployed Worker:

`https://YOUR-WORKER.workers.dev/`

The tester lets you change media type, sorting, year, rating, runtime, genres, original languages, production countries, certification, and upcoming mode. Genre filters accept readable genre names; production verification is automatic. It displays posters and pages through the same Eclipse endpoints. Eclipse pages return up to 30 titles by combining two TMDB discovery pages (TMDB itself returns at most 20 per discovery request).


### TV anime separation

The TV endpoint excludes anime using TMDB animation genre metadata, TV
`origin_country`, movie production countries, original language, and explicit
anime keywords. Japanese, Chinese, and Korean animation is routed out of the
ordinary TV results; Western animation remains eligible when it passes the
normal content filters. Seriesly eligibility checks both localized and
original TMDB title variants to avoid false negatives when its page displays
a different title.
