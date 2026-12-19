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


### Spanish-dub eligibility via RepelisHD

RepelisHD is the intended Spanish-audio source for both TV and movies. A title
passes the Spanish-dub check if it has **either** Latino or Castellano audio:
`LAT`, `CAS`, or `CAST`. The labels may be concatenated in page text
(for example, `LATCASSUB`); subtitle-only `SUB` markers do not count.

- TV discovery: read the RepelisHD catalogue filters
  `/explorar?t=tv&ver=latino&sort=valoracion&page=N` and
  `/explorar?t=tv&ver=castellano&sort=valoracion&page=N`, union the TMDB IDs
  in their `/ver-serie/{TMDB_ID}` links, then apply the remaining filters in
  TMDB-S.
- Movies: check the exact `/ver-pelicula/{TMDB_ID}` title page and read its
  audio-language marker. The RepelisHD ID routes match TMDB IDs, so title
  matching does not depend on fuzzy name comparisons.
- TMDB-S remains responsible for year, rating, age certification, runtime,
  genre, production, country, anime separation, and final result ordering.
  RepelisHD's verified ordering option is `sort=valoracion`; TMDB remains
  authoritative for the user's selected year/date ordering.

**Browser-backed retrieval:** direct Worker requests to RepelisHD are
blocked by its Cloudflare edge (HTTP 403 / error 1106), so TMDB-S now retrieves
RepelisHD pages through TinyFish TinyFetch
(`https://api.fetch.tinyfish.ai`), which renders the pages in a browser and
returns extracted content plus catalogue links. Add a GitHub Actions secret
named `TINYFISH_API_KEY` (create a key at `https://agent.tinyfish.ai/api-keys`);
the deploy workflow installs it as a secret on the filter Worker. No new
catalogue database or maintenance importer is involved. If the secret is
absent, native English/Spanish titles still work and titles needing the
RepelisHD exception fail closed. TV catalogue pages are fetched in batches and
their absolute links are mapped by exact TMDB ID; movie and fallback TV detail
pages are checked by exact TMDB ID. Successful lookups are cached for six
hours and negative/provider failures for ten minutes. TinyFetch has published
Hobby-plan daily and per-minute request limits, so unusually heavy browsing can
temporarily defer provider checks until its quota resets.

### Browser filter tester

Open the tester at the root of your deployed Worker:

`https://YOUR-WORKER.workers.dev/`

The tester lets you change media type, sorting, year, rating, runtime, genres, original languages, production countries, certification, and upcoming mode. Genre filters accept readable genre names; production verification is automatic. It displays posters and pages through the same Eclipse endpoints. Eclipse pages return up to 30 titles by combining two TMDB discovery pages (TMDB itself returns at most 20 per discovery request).


### TV anime separation

The TV endpoint excludes anime using TMDB animation genre metadata, TV
`origin_country`, movie production countries, original language, and explicit
anime keywords. Japanese, Chinese, and Korean animation is routed out of the
ordinary TV results; Western animation remains eligible when it passes the
normal content filters. RepelisHD TV catalogue IDs are matched directly to TMDB IDs; the title-page
fallback uses the same exact ID mapping.
