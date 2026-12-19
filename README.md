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


### Spanish-audio eligibility via Movie of the Night

TMDB-S uses the Movie of the Night Streaming Availability API as its Spanish
audio metadata source for **both movies and TV series**. It looks up each title
by its exact TMDB ID (`movie/{id}` or `tv/{id}`), not by fuzzy title matching.

- Only the API's `streamingOptions[].audios[]` entries count. Subtitle
  metadata is never treated as dubbing.
- Spanish is detected by the ISO 639-2 audio language code `spa` (with
  `es` accepted defensively). For TV, TMDB-S requests season-level data and
  accepts a show when its show or at least one season has a Spanish audio
  track.
- The check is used only for the existing Spanish-dub exception: it does not
  replace TMDB's year, rating, age certification, runtime, genre, production,
  country, anime-separation, or ordering filters.
- Positive matches are cached for 12 hours, negative matches for one hour,
  and temporary API failures for one minute. If the API key is absent or the
  provider is unavailable, the Spanish-dub exception fails closed; native
  English/Spanish titles continue to work.

**Required secret:** add `MOVIE_OF_THE_NIGHT_API_KEY` to the GitHub repository
Actions secrets. The deployment workflow copies it into the Cloudflare filter
Worker as a Worker secret when it is configured. Get an API key from
[Movie of the Night Developers](https://developers.movieofthenight.com/).
No browser relay, RepelisHD access, TinyFish, or always-on server is needed.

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
