const CACHE_TTL=24*60*60*1000;
const cache=new Map();
const spanishAudioCache=new Map();
const SPANISH_AUDIO_TTL=6*60*60*1000;
const seriesYonkisCatalogueCache=new Map();
const seriesYonkisCatalogueIndexCache=new Map();
const seriesYonkisCatalogueLoads=new Map();
const seriesYonkisTmdbMapCache=new Map();
const doramasFlixTmdbMapCache=new Map();
const languageReactorTmdbMapCache=new Map();
// Reuse the merged, de-duplicated and sorted mapped catalogue across scan
// cursors. Rebuilding and sorting all source rows for every 1-2 title batch
// repeatedly consumed the filter Worker's small CPU budget.
const mappedSortedEntriesCache=new Map();
const seasonRuntimeCache=new Map();
const searchTitleCache=new Map();
const seriesYonkisEdgeCache=globalThis.caches?.default;
const SERIESYONKIS_TTL=12*60*60*1000;
function sortDirectionForBoundary(sortBy){return String(sortBy||"").toLowerCase().endsWith(".desc")?"desc":"asc";}
function normalizeTitle(v){return String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();}
function normalizeLanguage(v){return String(v||"").trim().toLowerCase().replace(/_/g,"-").split("-")[0];}
async function loadSeriesYonkisCatalogue(media,env){
  const key=media==="movie"?"movie":"tv";
  const cached=seriesYonkisCatalogueCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.entries;
  const pending=seriesYonkisCatalogueLoads.get(key);
  if(pending) return pending;
  const load=(async()=>{
    if(!env?.ASSETS) throw new Error("SeriesYonkis static asset binding is missing.");
    // MyDubList-S pattern: browse requests read a prebuilt local asset instead
    // of crawling every upstream sitemap in the Worker invocation.
    const assetPath="/seriesyonkis/catalogue-"+key+".json";
    const response=await env.ASSETS.fetch(new Request(new URL(assetPath,"https://assets.local")));
    if(!response.ok) throw new Error("SeriesYonkis snapshot HTTP "+response.status+" for "+key);
    const payload=await response.json();
    const entries=Array.isArray(payload)?payload:payload.entries;
    if(!Array.isArray(entries)||!entries.length) throw new Error("SeriesYonkis "+key+" snapshot is empty or invalid");
    // Build a title -> years index once. Scanning the full 8k+ movie catalogue
    // for every TMDB candidate repeatedly burns the Worker CPU budget.
    const titleIndex=new Map();
    for(const entry of entries){
      const normalized=String(entry?.normalized||"");
      if(!normalized) continue;
      let years=titleIndex.get(normalized);
      if(!years){years=new Set();titleIndex.set(normalized,years);}
      const year=Number(entry.year)||0;
      years.add(year);
    }
    seriesYonkisCatalogueIndexCache.set(key,titleIndex);
    seriesYonkisCatalogueCache.set(key,{entries,expires:Date.now()+SERIESYONKIS_TTL});
    return entries;
  })();
  seriesYonkisCatalogueLoads.set(key,load);
  try{return await load;}finally{if(seriesYonkisCatalogueLoads.get(key)===load)seriesYonkisCatalogueLoads.delete(key);}
}
async function loadSeriesYonkisTmdbMap(media,env){
  const key=media==="movie"?"movie":"tv";
  const cached=seriesYonkisTmdbMapCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.payload;
  const response=await env.ASSETS.fetch(new Request(new URL("/seriesyonkis/tmdb-map-"+key+".json","https://assets.local")));
  if(!response.ok) throw new Error("SeriesYonkis TMDB mapping asset is not available for "+key+" (HTTP "+response.status+")");
  const payload=await response.json();
  if(!Array.isArray(payload.entries)||!payload.entries.length) throw new Error("SeriesYonkis TMDB mapping is empty or invalid for "+key);
  seriesYonkisTmdbMapCache.set(key,{payload,expires:Date.now()+SERIESYONKIS_TTL});
  return payload;
}
async function loadDoramasFlixTmdbMap(env){
  const cached=doramasFlixTmdbMapCache.get("tv");
  if(cached&&cached.expires>Date.now()) return cached.payload;
  if(!env?.ASSETS) return {entries:[],mappedCount:0,unmatchedCount:0};
  const response=await env.ASSETS.fetch(new Request(new URL("/doramasflix/tmdb-map-tv.json","https://assets.local")));
  if(response.status===404) return {entries:[],mappedCount:0,unmatchedCount:0};
  if(!response.ok) throw new Error("DoramasFlix TMDB mapping asset HTTP "+response.status);
  const payload=await response.json();
  if(!Array.isArray(payload.entries)) throw new Error("DoramasFlix TMDB mapping is invalid");
  doramasFlixTmdbMapCache.set("tv",{payload,expires:Date.now()+SERIESYONKIS_TTL});
  return payload;
}
async function loadLanguageReactorTmdbMap(media,env){
  const key=media==="movie"?"movie":"tv";
  const cached=languageReactorTmdbMapCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.payload;
  if(!env?.ASSETS) return {entries:[],mappedCount:0,unmatchedCount:0};
  try{
    const response=await env.ASSETS.fetch(new Request(new URL("/language-reactor/tmdb-map-"+key+".json","https://assets.local")));
    if(response.status===404) return {entries:[],mappedCount:0,unmatchedCount:0};
    if(!response.ok) throw new Error("Language Reactor TMDB mapping asset HTTP "+response.status);
    const payload=await response.json();
    if(!Array.isArray(payload.entries)) throw new Error("Language Reactor TMDB mapping is invalid");
    languageReactorTmdbMapCache.set(key,{payload,expires:Date.now()+SERIESYONKIS_TTL});
    return payload;
  }catch(error){
    // Language Reactor is an additive dub source. Its outage must not block
    // native TMDB results or the existing SeriesYonkis/DoramasFlix sources.
    console.warn("Language Reactor mapping unavailable for "+key+": "+(error instanceof Error?error.message:String(error)));
    return {entries:[],mappedCount:0,unmatchedCount:0,sourceUnavailable:true};
  }
}
// Convert mapped-source detail payloads back to TMDB Discover's browse shape.
// The app consumes TMDBSearchResult for both native and mapped catalogue rows;
// passing the full /tv/{id} or /movie/{id} detail object leaks nested detail-only
// fields (notably seasons) into that browse decoder and can make a whole row fail.
export function normalizeMappedBrowseResult(item,details,media){
  const detail=details&&typeof details==="object"?details:{};
  const snapshot=item&&typeof item==="object"?item:{};
  const firstString=(...values)=>values.find(value=>typeof value==="string"&&value.trim().length>0);
  const firstNumber=(predicate,...values)=>{
    for(const value of values){
      if(value===null||value===undefined||value==="") continue;
      const number=Number(value);
      if(Number.isFinite(number)&&predicate(number)) return number;
    }
    return undefined;
  };
  const firstStringArray=(...values)=>{
    for(const value of values){
      if(!Array.isArray(value)) continue;
      const strings=value.filter(entry=>typeof entry==="string"&&entry.trim().length>0);
      if(strings.length||value.length===0) return strings;
    }
    return undefined;
  };
  const rawId=firstNumber(value=>Number.isInteger(value)&&value>0&&value<=2147483647,detail.id,snapshot.id);
  if(rawId===undefined) throw new Error("Mapped TMDB result has no valid numeric identifier");
  const result={
    id:rawId,
    media_type:media==="movie"?"movie":"tv",
    popularity:firstNumber(value=>value>=0,detail.popularity,snapshot.popularity)??0,
    adult:typeof detail.adult==="boolean"?detail.adult:(typeof snapshot.adult==="boolean"?snapshot.adult:undefined),
    overview:firstString(detail.overview,snapshot.overview),
    poster_path:firstString(detail.poster_path,snapshot.poster_path),
    backdrop_path:firstString(detail.backdrop_path,snapshot.backdrop_path),
    original_language:firstString(detail.original_language,snapshot.original_language),
    origin_country:firstStringArray(detail.origin_country,snapshot.origin_country),
    vote_average:firstNumber(value=>value>=0&&value<=10,detail.vote_average,snapshot.vote_average),
    vote_count:firstNumber(value=>Number.isInteger(value)&&value>=0&&value<=2147483647,detail.vote_count,snapshot.vote_count),
    genre_ids:(()=>{
      const raw=Array.isArray(detail.genres)?detail.genres.map(genre=>genre?.id):
        (Array.isArray(detail.genre_ids)?detail.genre_ids:snapshot.genre_ids);
      if(!Array.isArray(raw)) return undefined;
      const tmdbIds=raw.map(value=>Number(value)).filter(value=>Number.isInteger(value)&&value>0&&value<=2147483647);
      return [...new Set([...tmdbIds,...doramasFlixSourceGenreIds(snapshot),...languageReactorSourceGenreIds(snapshot)])];
    })()
  };
  if(media==="movie"){
    result.title=firstString(detail.title,snapshot.title,snapshot.name);
    result.original_title=firstString(detail.original_title,snapshot.original_title);
    result.release_date=firstString(detail.release_date,snapshot.release_date);
  }else{
    result.name=firstString(detail.name,snapshot.name,snapshot.title);
    result.original_name=firstString(detail.original_name,snapshot.original_name,snapshot.original_title);
    result.first_air_date=firstString(detail.first_air_date,snapshot.first_air_date,snapshot.release_date);
  }
  if(snapshot.seriesyonkisMapped===true) result.seriesyonkisMapped=true;
  if(snapshot.doramasflixMapped===true) result.doramasflixMapped=true;
  if(snapshot.languageReactorMapped===true) result.languageReactorMapped=true;
  return Object.fromEntries(Object.entries(result).filter(([,value])=>value!==undefined));
}
// Regression: keep the mapped-genre eligibility path observable in the deployed Worker.
// Keep genre IDs captured in the Language Reactor-to-TMDB mapping as a
// separate eligibility source. TMDB detail responses can omit genres that
// were present when the verified Language Reactor title was mapped.
export function languageReactorSourceGenreIds(item){
  if(item?.languageReactorMapped!==true) return [];
  const raw=Array.isArray(item.languageReactorGenreIds)?item.languageReactorGenreIds:
    Array.isArray(item.genre_ids)?item.genre_ids:[];
  return [...new Set(raw.map(Number).filter(id=>Number.isInteger(id)&&id>0&&id<=2147483647))];
}

// TMDB has separate movie genre IDs for Fantasy (14) and Sci-Fi (878),
// but TV uses one combined Sci-Fi & Fantasy ID (10765). The app's genre
// picker can therefore send either movie ID while browsing TV. Normalize
// both selections to the TV combined genre. In the opposite direction, a
// selected TV combined genre must match either movie Fantasy or Sci-Fi.
export function expandFantasyGenreIds(media, values){
  const ids=(Array.isArray(values)?values:String(values||"").split(/[|,]/))
    .map(value=>String(value).trim()).filter(Boolean);
  const expanded=[...ids];
  // TV genre inclusion uses OR semantics, so either movie-side category must add the combined TV ID.
  if(media==="tv"&&(ids.includes("14")||ids.includes("878"))) expanded.push("10765");
  if(media==="movie"&&ids.includes("10765")) expanded.push("14","878");
  return [...new Set(expanded)];
}
// DoramasFlix's genre slugs describe the catalogue's source classification.
 // TMDB sometimes labels the same fantasy dorama only as Drama, so use these
 // trusted source genres for mapped-title eligibility without rewriting the
 // TMDB genre_ids returned to the app.
export function doramasFlixSourceGenreIds(item){
  if(item?.doramasflixMapped!==true) return [];
  const aliases={
    fantasia:10765,fantasy:10765,"ciencia-ficcion":10765,"ciencia ficcion":10765,
    accion:10759,action:10759,aventura:10759,adventure:10759,
    comedia:35,comedy:35,drama:18,crimen:80,crime:80,
    misterio:9648,mystery:9648,romance:10749,terror:27,horror:27,
    animacion:16,animation:16,familia:10751,family:10751,
    documental:99,documentary:99,western:37
  };
  const explicit=Array.isArray(item.source_genre_ids)
    ?item.source_genre_ids.map(Number).filter(id=>Number.isInteger(id)&&id>0):[];
  if(explicit.length) return [...new Set(explicit)];
  const slugs=Array.isArray(item.genreSlugs)?item.genreSlugs:[];
  return [...new Set(slugs.map(value=>String(value||"").trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[_\s]+/g,"-"))
    .map(slug=>aliases[slug]??aliases[slug.replace(/-/g," ")]).filter(id=>Number.isInteger(id)&&id>0))];
}
function seriesYonkisSortValue(item,field,media){
  if(field==="primary_release_date"||field==="release_date") return String(item.release_date||"");
  if(field==="first_air_date") return String(item.first_air_date||item.release_date||"");
  if(field==="title") return String(item.title||item.name||"");
  if(field==="name") return String(item.name||item.title||"");
  if(field==="original_title") return String(item.original_title||item.title||"");
  if(field==="original_name") return String(item.original_name||item.name||"");
  const value=Number(item[field]);
  return Number.isFinite(value)?value:0;
}
// Keep Language Reactor genre evidence when a title is already present in another catalogue.
export function mergeLanguageReactorGenreMetadata(item,source){
  if(!source) return item;
  return {...item,languageReactorMapped:true,
    languageReactorGenres:Array.isArray(source.languageReactorGenres)?source.languageReactorGenres:[],
    languageReactorGenreIds:Array.isArray(source.languageReactorGenreIds)?source.languageReactorGenreIds:[]};
}
async function scanSeriesYonkis(body,media,env){
  const payload=await loadSeriesYonkisTmdbMap(media,env);
  const doramasFlixPayload=media==="tv"?await loadDoramasFlixTmdbMap(env):{entries:[]};
  const languageReactorPayload=await loadLanguageReactorTmdbMap(media,env);
  const params=new URLSearchParams(String(body.params||""));
  const sortBy=String(params.get("sort_by")||"popularity.desc");
  const [sortField,direction]=sortBy.split(".");
  const desc=direction==="desc";
  const cacheKey=[media,sortField,desc? "desc":"asc",payload.mappingVersion||0,payload.entries?.length||0,
    doramasFlixPayload.mappingVersion||0,doramasFlixPayload.entries?.length||0,
    languageReactorPayload.mappingVersion||0,languageReactorPayload.entries?.length||0].join(":");
  let unique=mappedSortedEntriesCache.get(cacheKey);
  if(!unique){
    const seriesYonkisIds=new Set((payload.entries||[]).map(item=>String(item.id)));
    const doramasFlixIds=new Set((doramasFlixPayload.entries||[]).map(item=>String(item.id)));
    const languageReactorById=new Map((languageReactorPayload.entries||[]).map(item=>[String(item.id),item]));
    const mergeLRGenres=item=>mergeLanguageReactorGenreMetadata(item,languageReactorById.get(String(item.id)));
    const mappedEntries=[
      ...(payload.entries||[]).map(item=>mergeLRGenres({...item,doramasflixMapped:false,seriesyonkisMapped:true,languageReactorMapped:false})),
      ...(doramasFlixPayload.entries||[])
        .filter(item=>!seriesYonkisIds.has(String(item.id)))
        .map(item=>mergeLRGenres({...item,doramasflixMapped:true,seriesyonkisMapped:false,languageReactorMapped:false})),
      ...(languageReactorPayload.entries||[])
        .filter(item=>!seriesYonkisIds.has(String(item.id))&&!doramasFlixIds.has(String(item.id)))
        .map(item=>({...item,doramasflixMapped:false,seriesyonkisMapped:false,languageReactorMapped:true}))
    ];
    unique=[...new Map(mappedEntries.map(item=>[String(item.id),item])).values()];
    unique.sort((a,b)=>{
      const av=seriesYonkisSortValue(a,sortField,media),bv=seriesYonkisSortValue(b,sortField,media);
      const cmp=typeof av==="number"&&typeof bv==="number"?av-bv:String(av).localeCompare(String(bv),undefined,{sensitivity:"base"});
      return (desc?-cmp:cmp)||Number(a.id)-Number(b.id);
    });
    if(mappedSortedEntriesCache.size>=8) mappedSortedEntriesCache.delete(mappedSortedEntriesCache.keys().next().value);
    mappedSortedEntriesCache.set(cacheKey,unique);
  }
  const minDate=params.get(media==="movie"?"primary_release_date.gte":"first_air_date.gte")||"";
  const maxDate=params.get(media==="movie"?"primary_release_date.lte":"first_air_date.lte")||"";
  const includeGenres=expandFantasyGenreIds(media,(params.get("with_genres")||"").split(/[|,]/));
  const excludeGenres=expandFantasyGenreIds(media,(params.get("without_genres")||"").split(/[|,]/));
  const preferredCountries=(body.countryInclude||[]).map(value=>String(value).toUpperCase());
  const candidates=unique.filter(item=>{
    const native=["en","es"].includes(normalizeLanguage(item.original_language));
    const itemCountries=(item.origin_country||[]).map(value=>String(value).toUpperCase());
    const outsideTvRegion=media==="tv"&&preferredCountries.length>0&&!itemCountries.some(country=>preferredCountries.includes(country));
    if(native&&!outsideTvRegion) return false;
    const date=String(item.release_date||"");
    if(minDate&&date<minDate) return false;
    if(maxDate&&date>maxDate) return false;
    // Genre acceptance is checked against full TMDB details below.
    return true;
  });
  const page=Math.max(1,Math.min(500,Number(body.page)||1));
  // Page boundaries must be calculated after every eligibility check. Taking
  // a raw 20-item slice first lets rejected genre/rating/runtime candidates
  // consume slots and pushes newer qualifying titles onto later pages.
  const startOffset=Math.max(0,Number(body.offset)||0);
  // Keep each invocation comfortably below Cloudflare's CPU budget. Each
  // candidate can trigger detail parsing, certification checks and a main-season
  // runtime lookup, so a small resumable batch is safer than a wide Promise.all.
  // A single mapped title per invocation keeps detail parsing, certification,
  // and episode-runtime verification below the Workers CPU ceiling. The
  // outer scanner can still advance independent cursor pages concurrently.
  const batchSize=4;
  const endOffset=Math.min(unique.length,startOffset+batchSize);
  const mappedEligibleCount=Math.max(0,Number(body.mappedEligibleCount)||0);
  const mappedTargetCount=Math.max(20,Number(body.mappedTargetCount)||page*20);
  const results=[];
  let checks=0,matches=0,doramasFlixMatches=0,languageReactorMatches=0;
  let scanned=0;
  const minRating=Number(params.get("vote_average.gte")||0);
  for(let offset=startOffset;offset<endOffset&&mappedEligibleCount+results.length<mappedTargetCount;offset+=batchSize){
    const batchItems=unique.slice(offset,offset+batchSize);
    const detailRows=await Promise.all(batchItems.map(item=>tmdbDetails(media,item.id,env,"browse")));
    const checked=await Promise.all(batchItems.map((item,index)=>evaluate({
      ...(detailRows[index]||{}),...item,
      title:media==="movie"?(detailRows[index]?.title||item.title):undefined,
      name:media==="tv"?(detailRows[index]?.name||item.title):undefined,
      original_title:media==="movie"?(detailRows[index]?.original_title||item.original_title):undefined,
      original_name:media==="tv"?(detailRows[index]?.original_name||item.original_title):undefined,
      first_air_date:media==="tv"?(detailRows[index]?.first_air_date||item.release_date):undefined,
      seriesyonkisMapped:item.seriesyonkisMapped===true,
      doramasflixMapped:item.doramasflixMapped===true,
      languageReactorMapped:item.languageReactorMapped===true
    },media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.maxAgeRating,body.hideAllAges,body.minRuntime,body.ignoreLanguage,detailRows[index])));
    scanned+=batchItems.length;
    checks+=checked.filter(item=>item.seriesYonkisChecked).length;
    matches+=checked.filter(item=>item.seriesYonkisMatched).length;
    doramasFlixMatches+=checked.filter(item=>item.doramasFlixMatched).length;
    languageReactorMatches+=checked.filter(item=>item.languageReactorMatched).length;
    const failed=checked.filter(item=>item.verificationError);
    if(failed.length) return {error:"SeriesYonkis mapped-title verification failed.",retryable:true,failedIds:failed.map(item=>item.id)};
    const metadataEligibleIds=new Set(batchItems.filter((item,index)=>{
      const details=detailRows[index];
      if(!details) return false;
      const rating=Number(details.vote_average??item.vote_average??0);
      if(rating<minRating) return false;
      const tmdbGenres=(Array.isArray(details.genres)?details.genres.map(genre=>String(genre.id)):
        Array.isArray(item.genre_ids)?item.genre_ids.map(String):[]);
      const genres=[...new Set([
        ...tmdbGenres,
        ...doramasFlixSourceGenreIds(item).map(String),
        ...languageReactorSourceGenreIds(item).map(String)
      ])];
      if(includeGenres.length&&!includeGenres.some(id=>genres.includes(id))) return false;
      if(excludeGenres.some(id=>genres.includes(id))) return false;
      return true;
    }).map(item=>String(item.id)));
    const eligibleIds=new Set(checked.filter(item=>item.eligible&&metadataEligibleIds.has(String(item.id))).map(item=>String(item.id)));
    results.push(...batchItems.map((item,index)=>({item,index}))
      .filter(({item})=>eligibleIds.has(String(item.id))).map(({item,index})=>
        normalizeMappedBrowseResult(item,detailRows[index]||{},media)));
  }
  const totalPages=Math.max(1,Math.ceil(unique.length/20));
  const pageResults=results;
  const nextOffset=Math.min(endOffset,startOffset+scanned);
  const targetReached=mappedEligibleCount+results.length>=mappedTargetCount;
  const scanComplete=nextOffset>=unique.length;
  const batch=unique.slice(startOffset,endOffset);
  const boundaryValues=batch.map(item=>seriesYonkisSortValue(item,sortField,media)).filter(value=>value!==""&&value!==undefined);
  const sortBoundary=boundaryValues.length?boundaryValues.reduce((best,value)=>{
    const comparison=typeof best==="number"&&typeof value==="number"?value-best:String(value).localeCompare(String(best),undefined,{sensitivity:"base"});
    return desc?(comparison<0?value:best):(comparison>0?value:best);
  }):null;
  const languageReactorGenreDiagnostics=["218539","93405","491584"].map(id=>{
    const candidateIndex=unique.findIndex(item=>String(item.id)===id);
    const item=candidateIndex>=0?unique[candidateIndex]:null;
    return item?{
      id,candidate:candidateIndex>=0,candidateIndex,
      candidatePage:candidateIndex>=0?Math.floor(candidateIndex/20)+1:null,
      seriesYonkisMapped:item.seriesyonkisMapped===true,
      doramasflixMapped:item.doramasflixMapped===true,
      languageReactorMapped:item.languageReactorMapped===true,
      originalLanguage:item.original_language,
      releaseDate:item.release_date,
      sourceGenres:item.languageReactorGenres||[],
      sourceGenreIds:languageReactorSourceGenreIds(item),
      tmdbGenreIds:item.genre_ids||[],
      selectedGenreIds:includeGenres,
      excludedGenreIds:excludeGenres
    }: {id,found:false};
  });
  return {page,total_pages:totalPages,total_results:unique.length,eligible_scanned:results.length,nextOffset,targetReached,scanComplete,sortBoundary,seriesYonkisChecks:checks,seriesYonkisMatches:matches,doramasFlixMatches,languageReactorMatches,languageReactorGenreDiagnostics,results:pageResults};
}
async function hasSpanishDub(media,item,env){
  const key=media+":"+String(item.id);
  const cached=spanishAudioCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.available;
  try{
    const translations=Array.isArray(item.translations?.translations)?item.translations.translations:[];
    const alternativeTitles=Array.isArray(item.alternative_titles?.results)?item.alternative_titles.results:
      Array.isArray(item.alternative_titles?.titles)?item.alternative_titles.titles:[];
    const names=[item.title,item.name,item.original_title,item.original_name,
      ...translations.map(t=>t.data?.title||t.data?.name),
      ...alternativeTitles.map(t=>t.title||t.name)]
      .filter(Boolean).map(normalizeTitle).filter(Boolean);
    const nameSet=new Set(names);
    const date=String(item.release_date||item.first_air_date||"").slice(0,4);
    const year=date&&/^\d{4}$/.test(date)?Number(date):null;
    await loadSeriesYonkisCatalogue(media,env);
    const titleIndex=seriesYonkisCatalogueIndexCache.get(media==="movie"?"movie":"tv");
    const available=[...nameSet].some(name=>{
      const matchingYears=titleIndex?.get(name);
      return !!matchingYears&&[...matchingYears].some(entryYear=>!entryYear||!year||Math.abs(entryYear-year)<=1);
    });
    // A title-only miss is not definitive: TMDB translations may provide the
    // Spanish catalogue spelling. Cache positives immediately, but cache a
    // negative only after translation metadata has been checked.
    const hasTranslations=Array.isArray(item.translations?.translations);
    if(available||hasTranslations) {
      spanishAudioCache.set(key,{available,expires:Date.now()+(available?SERIESYONKIS_TTL:60*60*1000)});
    }
    return available;
  }catch{
    spanishAudioCache.set(key,{available:false,expires:Date.now()+60*1000});
    return false;
  }
}
const detailsCache=new Map();
// Do not add an artificial per-request delay here. Eligibility checks already
// use bounded batches, TMDB's own 429/5xx retry policy, and Cloudflare edge
// caching. A fixed 350 ms sleep multiplied across every detail request made
// sparse catalogue pages needlessly slow (often by several seconds).
const TMDB_DETAIL_CONCURRENCY = 10;
let activeTMDBDetailRequests = 0;
const tmdbDetailWaiters = [];
async function fetchTmdbWithLimit(url,options){
  // scan-pages may verify several Discover shards concurrently. Bound detail
  // requests across the whole filter-worker isolate, not just within each
  // shard, so parallel pages cannot multiply eight requests into dozens and
  // trigger TMDB 429s that abort an otherwise valid browse page.
  if(activeTMDBDetailRequests>=TMDB_DETAIL_CONCURRENCY){
    await new Promise(resolve=>tmdbDetailWaiters.push(resolve));
  }
  activeTMDBDetailRequests++;
  try{
    return await fetch(url,options);
  }finally{
    activeTMDBDetailRequests--;
    const next=tmdbDetailWaiters.shift();
    if(next) next();
  }
}
function tmdbRetryDelay(response,attempt){
  const header=String(response?.headers?.get("Retry-After")||"").trim();
  const seconds=Number(header);
  if(header&&Number.isFinite(seconds)&&seconds>0) return Math.min(8000,Math.max(1000,seconds*1000));
  const date=header?Date.parse(header):NaN;
  if(Number.isFinite(date)&&date>Date.now()) return Math.min(8000,Math.max(1000,date-Date.now()));
  return Math.min(6000,1500*Math.pow(2,attempt));
}
async function fetchTmdbDetailsUncached(media,id,env,profile="full"){
  // Mapped browse candidates already have a SeriesYonkis identity proof, so
  // they do not need TMDB translations/alternative-title payloads. Keep those
  // heavier appendices for ordinary candidates that may need alias matching.
  const cacheKey=media+":"+String(id)+":"+profile;
  const cached=detailsCache.get(cacheKey);
  if(cached&&cached.expires>Date.now()) return cached.value;
  const append=profile==="browse"
    ?(media==="tv"?"content_ratings,keywords":"release_dates,keywords")
    :(media==="tv"?"content_ratings,keywords,translations,alternative_titles":"release_dates,keywords,translations,alternative_titles");
  const url=new URL("https://api.themoviedb.org/3/"+media+"/"+encodeURIComponent(String(id)));
  url.searchParams.set("api_key",env.TMDB_API_KEY);
  url.searchParams.set("append_to_response",append);
  let lastError;
  for(let attempt=0;attempt<4;attempt++){
    try{
      const response=await fetchTmdbWithLimit(url,{
        headers:{accept:"application/json"},
        signal:AbortSignal.timeout(6000),
        // TMDB detail payloads are shared across users and filter profiles.
        // Cache at Cloudflare's edge as well as in isolate memory so a cold
        // Worker instance does not repeat hundreds of identical detail calls.
        cf:{cacheEverything:true,cacheTtl:86400}
      });
      const text=await response.text();
      if(!response.ok){
        // Discover can contain stale/deleted IDs. A definitive TMDB 404 is
        // not transient: discard that candidate instead of failing the whole
        // scan page and retrying the same permanently missing title forever.
        if(response.status===404){detailsCache.set(cacheKey,{value:null,expires:Date.now()+15*60*1000});return null;}
        lastError=new Error("TMDB details HTTP "+response.status+": "+text.slice(0,200));
        if(response.status!==429&&response.status<500) throw lastError;
        const retryDelay=tmdbRetryDelay(response,attempt);
        if(attempt<3) await new Promise(resolve=>setTimeout(resolve,retryDelay));
        continue;
      }
      const details=JSON.parse(text);
      detailsCache.set(cacheKey,{value:details,expires:Date.now()+CACHE_TTL});
      return details;
    }catch(error){
      lastError=error instanceof Error?error:new Error(String(error));
      if(lastError.message.startsWith("TMDB details HTTP ")&&!/HTTP (429|5\\d\\d):/.test(lastError.message)) throw lastError;
      if(attempt<3) await new Promise(resolve=>setTimeout(resolve,Math.min(6000,1000*Math.pow(2,attempt))));
    }
  }
  throw lastError||new Error("TMDB details request failed");
}
// Collapse concurrent requests for the same title/profile. Browse and full profiles
// intentionally remain distinct because full includes translation aliases, but a
// full payload is a safe superset for a browse verification request.
const detailsInFlight=new Map();
async function tmdbDetails(media,id,env,profile="full"){
  const key=media+":"+String(id)+":"+profile;
  const cached=detailsCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.value;
  if(profile==="browse"){
    const full=detailsCache.get(media+":"+String(id)+":full");
    if(full&&full.expires>Date.now()) return full.value;
  }
  const pending=detailsInFlight.get(key);
  if(pending) return pending;
  const request=fetchTmdbDetailsUncached(media,id,env,profile);
  detailsInFlight.set(key,request);
  try{return await request;}
  finally{if(detailsInFlight.get(key)===request) detailsInFlight.delete(key);}
}

// Prefer TMDB's episode_run_time summary. If it is missing, inspect only
// the first non-special season; this keeps runtime qualification accurate
// without counting specials or adding season requests for rejected titles.
async function tvEpisodeRuntimeValues(id,details,env){
  const direct=Array.isArray(details.episode_run_time)
    ?details.episode_run_time.map(Number).filter(x=>Number.isFinite(x)&&x>0)
    :[];
  if(direct.length) return direct;
  const mainSeason=(details.seasons||[])
    .filter(x=>Number(x.season_number)>0)
    .sort((a,b)=>Number(a.season_number)-Number(b.season_number))[0];
  if(!mainSeason||!env?.TMDB_API_KEY) return [];
  const seasonNumber=Number(mainSeason.season_number);
  const key=String(id)+":"+seasonNumber;
  const cached=seasonRuntimeCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.values;
  const url=new URL("https://api.themoviedb.org/3/tv/"+encodeURIComponent(String(id))+"/season/"+seasonNumber);
  url.searchParams.set("api_key",env.TMDB_API_KEY);
  let lastError;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const response=await fetchTmdbWithLimit(url,{
        headers:{accept:"application/json"},
        signal:AbortSignal.timeout(12000),
        cf:{cacheEverything:true,cacheTtl:86400}
      });
      if(!response.ok){
        lastError=new Error("TMDB season runtime HTTP "+response.status);
        if(response.status!==429&&response.status<500) break;
        if(attempt<2) await new Promise(resolve=>setTimeout(resolve,Math.min(12000,2000*Math.pow(2,attempt))));
        continue;
      }
      const data=await response.json();
      const values=(data.episodes||[])
        .filter(ep=>Number(ep.season_number??seasonNumber)===seasonNumber)
        .map(ep=>Number(ep.runtime))
        .filter(x=>Number.isFinite(x)&&x>0);
      seasonRuntimeCache.set(key,{values,expires:Date.now()+CACHE_TTL});
      return values;
    }catch(error){
      lastError=error instanceof Error?error:new Error(String(error));
      if(attempt<2) await new Promise(resolve=>setTimeout(resolve,750*Math.pow(2,attempt)));
    }
  }
  // A missing runtime value is a legitimate failed eligibility check only
  // when TMDB successfully returned the season payload. A failed request must
  // propagate so the caller can retry the same Discover page instead of
  // permanently advancing past this title.
  if(lastError) throw lastError;
  return [];
}
function official(details){
  return (details.production_companies||[]).some(c=>{
    const name=String(c?.name||"").trim().toLowerCase(),id=Number(c?.id);
    return !!name&&Number.isSafeInteger(id)&&id>0&&!/(unknown|unofficial|fan[ -]?made|fan[ -]?film|non[ -]?official)/i.test(name);
  });
}
function isAnime(item,details,media){
  const genreIds=new Set([
    ...(item.genre_ids||[]).map(String),
    ...(details.genres||[]).map(g=>String(g.id))
  ]);
  const isAnimation=genreIds.has("16");
  const countries=[
    ...(item.origin_country||[]),
    ...(details.origin_country||[]),
    ...(details.production_countries||[]).map(c=>c.iso_3166_1||"")
  ].map(c=>String(c).toUpperCase());
  const origin=normalizeLanguage(details.original_language||item.original_language);
  const keywords=(media==="movie"?(details.keywords?.keywords||[]):(details.keywords?.results||[]))
    .map(k=>String(k.name||"").toLowerCase());
  const animeKeyword=keywords.some(k=>/\banime\b|japanese animation|anime series|anime film|animation from japan/.test(k));
  // Native English- and Spanish-language titles belong in the regular TMDB
  // catalogue even when TMDB tags them as "anime" or "anime inspired".
  // Anime dub qualification is separate; a broad keyword must not override
  // native-language eligibility in the regular catalogue.
  if(origin==="en"||origin==="es") return false;
  // For non-native titles, retain explicit anime metadata and the existing
  // Japanese/Chinese/Korean animation-origin classification.
  return animeKeyword || (isAnimation && (origin==="ja"||countries.some(c=>["JP","CN","KR"].includes(c))));
}
// Normalize TMDB certification labels from different countries into a conservative age floor.
// Unknown non-empty labels fail closed: an unrecognized rating must never be treated as 13+.
export function certificationAge(value){
  const normalized=String(value??"").normalize("NFKC").trim().toUpperCase();
  if(!normalized) return null;
  const key=normalized.replace(/\s+/g,"").replace(/[._-]+/g,"");
  const ages={
    "0":0,"0+":0,"G":0,"U":0,"TP":0,"ATP":0,"APTA":0,"L":0,"LIVRE":0,
    "ALL":0,"ALLAGES":0,"EVERYONE":0,"TOUTPUBLIC":0,"TOUSPUBLICS":0,
    "TVY":0,"TVG":0,"普遍级":0,"适合所有年龄":0,"전체관람가":0,"전체이용가":0,
    "6":6,"6+":6,"6A":6,"7":7,"7+":7,"7A":7,"TVY7":7,"TVY7FV":7,"UA7+":7,"U/A7+":7,"C8":8,"C8+":8,
    "PG":8,"IIA":8,
    "8":8,"8+":8,"10":10,"10+":10,"10A":10,"TVPG":10,
    "12":12,"12+":12,"12A":12,"12A+":12,"B":12,"PG12":12,"12세":12,"12세이상":12,"12세이상관람가":12,
    "IIB":15,"儿童不宜":12,
    "13":13,"13+":13,"+13":13,"PG13":13,"UA13+":13,"U/A13+":13,
    "TV14":14,"14":14,"14+":14,"14A":14,
    "M":15,"15":15,"15+":15,"MA15+":15,"B15":15,"R15+":15,"R15":15,"15세":15,"15세이상":15,"15세이상관람가":15,
    "16":16,"16+":16,"16A":16,"UA16+":16,"U/A16+":16,"16세":16,"16세이상":16,"16세이상관람가":16,
    "TVMA":17,"R":17,"17":17,"17+":17,
    "18":18,"18+":18,"18A":18,"R18+":18,"R18":18,"NC17":18,"A":18,"D":18,"C":0,"III":18,"18세":18,"19세":19,"청소년관람불가":19
  };
  return Object.prototype.hasOwnProperty.call(ages,key)?ages[key]:null;
}
export function passesCertificationFloor(entries,minAgeRating=13,maxAgeRating=99,hideAllAges=false){
  const labels=(Array.isArray(entries)?entries:[]).map(value=>String(value??"").trim()).filter(Boolean);
  if(!labels.length) return false;
  const ages=labels.map(certificationAge);
  if(ages.some(age=>age===null)) return false;
  const minRaw=Number(minAgeRating??13),maxRaw=Number(maxAgeRating??99);
  const minimum=Number.isFinite(minRaw)?minRaw:13;
  const maximum=Number.isFinite(maxRaw)?maxRaw:99;
  return ages.every(age=>age>=minimum&&age<=maximum&&!(hideAllAges&&age===0));
}
// Canada is authoritative when it has a recognized rating; Spain is the
// first fallback. If neither market has a rating, use the title's own origin
// market before considering other TMDB markets. This keeps imported foreign
// titles (for example, a German show with a verified Spanish dub) age-checkable
// without silently treating a missing Canadian/Spanish rating as 13+.
export function preferredCertificationEntries(media,details,certCountry="US"){
  const entriesFor=(country)=>{
    if(media==="tv"){
      return (details?.content_ratings?.results||[])
        .filter(entry=>String(entry?.iso_3166_1||"").toUpperCase()===country)
        .map(entry=>String(entry?.rating??"").trim())
        .filter(value=>value&&certificationAge(value)!==null);
    }
    return (details?.release_dates?.results||[])
      .filter(entry=>String(entry?.iso_3166_1||"").toUpperCase()===country)
      .flatMap(entry=>(entry?.release_dates||[])
        .map(release=>String(release?.certification??"").trim())
        .filter(value=>value&&certificationAge(value)!==null));
  };
  const originCountries=media==="tv"
    ?(details?.origin_country||[])
    :(details?.production_countries||[]).map(entry=>entry?.iso_3166_1);
  const availableCountries=media==="tv"
    ?(details?.content_ratings?.results||[]).map(entry=>entry?.iso_3166_1)
    :(details?.release_dates?.results||[]).map(entry=>entry?.iso_3166_1);
  // The explicitly selected certification market is authoritative. When it
  // has no recognized rating, fall back to CA/ES and then the requested Asian
  // and Turkish markets before checking the title's own origin markets.
  // Never substitute a different market merely because its rating is lower.
  const countries=[...new Set([certCountry,"CA","ES","KR","TR","JP","CN",...originCountries,...availableCountries]
    .map(country=>String(country||"").toUpperCase()).filter(Boolean))];
  for(const country of countries){
    const entries=entriesFor(country);
    if(entries.some(entry=>certificationAge(entry)!==null)) return entries;
  }
  return [];
}
async function evaluate(item,media,env,countryExclude,countryInclude,languageInclude,languageExclude,certCountry,minAgeRating,maxAgeRating,hideAllAges,minRuntime,ignoreLanguage,preloadedDetails){
  try{
    const included=(languageInclude||["en","es"]).map(normalizeLanguage);
    const excluded=(languageExclude||[]).map(normalizeLanguage);
    const itemOrigin=normalizeLanguage(item.original_language);
    const nativeAllowedFromItem=!!ignoreLanguage||(included.includes(itemOrigin)&&!excluded.includes(itemOrigin));
    const spanishAllowed=!ignoreLanguage&&included.includes("es")&&!excluded.includes("es");
    const preferredCountries=(countryInclude||[]).map(x=>String(x).toUpperCase());
    const itemCountries=(item.origin_country||[]).map(x=>String(x).toUpperCase());
    const itemInPreferredCountry=!preferredCountries.length||itemCountries.some(c=>preferredCountries.includes(c));
    // Reject foreign-language / out-of-region candidates before fetching full
    // TMDB details when SpanishDB cannot verify the Spanish-dub exception.
    const needsSpanishAudio=spanishAllowed&&(!nativeAllowedFromItem||(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry));
    // Only candidates with verified Spanish-dub evidence may pass the early
    // foreign-language gate: either a SeriesYonkis mapping or a DoramasFlix
    // entry from its Castellano/Latino dubbed-only filters.
    if(needsSpanishAudio&&item.seriesyonkisMapped!==true&&item.doramasflixMapped!==true&&item.languageReactorMapped!==true)
      return {id:String(item.id),eligible:false,seriesYonkisChecked:false,seriesYonkisMatched:false,doramasFlixMatched:false};
    // Reject candidates using Discover's cheap fields before any detail
    // subrequest. This is the same metadata-first pattern used by MyDubList-S.
    if(!ignoreLanguage&&!nativeAllowedFromItem&&!spanishAllowed) return {id:String(item.id),eligible:false,seriesYonkisChecked:false,seriesYonkisMatched:false};
    if(!ignoreLanguage&&media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry&&!spanishAllowed) return {id:String(item.id),eligible:false,seriesYonkisChecked:false,seriesYonkisMatched:false};
    if((countryExclude||[]).some(code=>itemCountries.includes(String(code).toUpperCase()))) return {id:String(item.id),eligible:false,seriesYonkisChecked:false,seriesYonkisMatched:false};
    // Load TMDB's complete translation list before deciding a SeriesYonkis
    // miss. Discover items can carry an empty/partial translations property;
    // checking them first could cache a false negative and hide a valid Spanish
    // title alias on this page or any later resumed page.
    const mappedAudioProof=item.seriesyonkisMapped===true||item.doramasFlixMapped===true||item.languageReactorMapped===true;
    const details=preloadedDetails??await tmdbDetails(media,item.id,env,mappedAudioProof?"browse":"full");
    // A missing TMDB resource is an ineligible stale Discover candidate, not
    // a verification outage. Keep scanning the rest of the page normally.
    if(!details) return {id:String(item.id),eligible:false,seriesYonkisChecked:false,seriesYonkisMatched:false};
    const tmdbOfficial=official(details);
    // A SeriesYonkis catalogue match is also an accepted proof that the title
    // has an official production, even when TMDB omits production companies.
    // Check it for non-native titles (Spanish-audio qualification) and as a
    // fallback when TMDB has no verified production company.
    const seriesYonkisChecked=needsSpanishAudio||!tmdbOfficial;
    const seriesYonkisMatched=seriesYonkisChecked
      ? (item.seriesyonkisMapped===true || (!item.doramasflixMapped&&!item.languageReactorMapped&&await hasSpanishDub(media,{...item,translations:details.translations,alternative_titles:details.alternative_titles},env)))
      : false;
    const doramasFlixMatched=seriesYonkisChecked&&item.doramasflixMapped===true;
    const languageReactorMatched=seriesYonkisChecked&&item.languageReactorMapped===true;
    const spanishAudio=needsSpanishAudio&&(seriesYonkisMatched||doramasFlixMatched||languageReactorMatched);
    const editorialText=(String(item.title||item.name||"")+" "+String(details.overview||item.overview||"")).toLowerCase();
    const editorialKeywords=(media==="movie"?(details.keywords?.keywords||[]):(details.keywords?.results||[]))
      .map(keyword=>String(keyword.name||"").toLowerCase());
    if(/\bpodcast\b|\bmusical\b/.test(editorialText)||
       editorialKeywords.some(keyword=>keyword.includes("podcast")||keyword.includes("musical"))) {
      return {id:String(item.id),eligible:false};
    }
    if(!nativeAllowedFromItem&&!spanishAudio) return {id:String(item.id),eligible:false};
    if(!ignoreLanguage&&media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry&&!spanishAudio) return {id:String(item.id),eligible:false,seriesYonkisChecked,seriesYonkisMatched};
    const origin=normalizeLanguage(details.original_language||item.original_language);
    const countries=[...itemCountries,...(details.production_countries||[]).map(c=>String(c.iso_3166_1||"").toUpperCase())];
    const countryBlocked=countries.some(c=>(countryExclude||[]).map(x=>String(x).toUpperCase()).includes(c));
    const nativeAllowed=!!ignoreLanguage||(included.includes(origin)&&!excluded.includes(origin));
    const originInPreferredCountry=countries.some(c=>preferredCountries.includes(c));
    const countryAllowed=media!=="tv"||!!ignoreLanguage||!preferredCountries.length||originInPreferredCountry||spanishAudio;
    const ratingEntries=preferredCertificationEntries(media,details,certCountry);
    const ageAllowed=passesCertificationFloor(ratingEntries,minAgeRating,maxAgeRating,hideAllAges);
    // Either trusted catalogue is valid source evidence: SeriesYonkis identity mapping or DoramasFlix's separate Castellano/Latino dubbed-only paths.
    const isOfficial=tmdbOfficial||seriesYonkisMatched||doramasFlixMatched||languageReactorMatched, anime=isAnime(item,details,media);
    const otherwiseEligible=isOfficial&&!anime&&!countryBlocked&&countryAllowed&&(nativeAllowed||spanishAudio)&&ageAllowed;
    if(!otherwiseEligible) return {id:String(item.id),eligible:false,seriesYonkisChecked,seriesYonkisMatched,doramasFlixMatched,languageReactorMatched};
    // Runtime fallback is the most expensive metadata check. Fetch a main-season
    // episode only after every other eligibility rule has passed.
    const runtimeValues=media==="tv"?await tvEpisodeRuntimeValues(item.id,details,env):[details.runtime];
    const runtimeAllowed=runtimeValues.length>0&&runtimeValues.some(value=>Number(value)>=Number(minRuntime??20));
    return {id:String(item.id),eligible:runtimeAllowed,seriesYonkisChecked,seriesYonkisMatched,doramasFlixMatched,languageReactorMatched};
  }catch(error){
    // Do not turn transient TMDB/detail/season failures into permanent
    // ineligible decisions. The scan endpoint recognizes this marker and
    // fails the whole upstream page so the same page can be retried.
    return {
      id:String(item.id),
      eligible:false,
      verificationError:true,
      error:error instanceof Error?error.message:String(error),
      seriesYonkisChecked:false,
      seriesYonkisMatched:false
    };
  }
}
function obviouslyAnime(item,media){
  if(media!=="tv") return false;
  const genres=(item.genre_ids||[]).map(Number);
  const language=normalizeLanguage(item.original_language);
  const countries=(item.origin_country||[]).map(x=>String(x).toUpperCase());
  return genres.includes(16)&&(["ja","zh","ko"].includes(language)||countries.some(c=>["JP","CN","KR"].includes(c)));
}
export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(request.method==="OPTIONS") return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-methods":"POST, OPTIONS","access-control-allow-headers":"content-type"}});
    if(request.method==="GET"&&url.pathname==="/seriesyonkis-map-health"){
      try{
        const [tv,movie,doramasFlix]=await Promise.all([
          loadSeriesYonkisTmdbMap("tv",env),loadSeriesYonkisTmdbMap("movie",env),loadDoramasFlixTmdbMap(env)
        ]);
        const seriesIds=new Set(tv.entries.map(item=>String(item.id)));
        return Response.json({ok:true,mappings:{
          tv:{version:Number(tv.mappingVersion||0),mapped:tv.entries.length,unmatched:Number(tv.unmatchedCount||0),snapshot:Number(tv.snapshotCount||0)},
          movie:{version:Number(movie.mappingVersion||0),mapped:movie.entries.length,unmatched:Number(movie.unmatchedCount||0),snapshot:Number(movie.snapshotCount||0)},
          doramasflix:{version:Number(doramasFlix.mappingVersion||0),mapped:doramasFlix.entries.length,unmatched:Number(doramasFlix.unmatchedCount||0),snapshot:Number(doramasFlix.catalogueCount||0),alreadyMappedBySeriesYonkis:doramasFlix.entries.filter(item=>seriesIds.has(String(item.id))).length}
        },knownMapped:{
          darkTv:tv.entries.some(item=>String(item.id)==="70523"),
          gladiatorMovie:movie.entries.some(item=>String(item.id)==="98"),
          foreignLanguageHeroMovie:movie.entries.some(item=>String(item.id)==="79"),
          piratesDeadMansChest:movie.entries.some(item=>String(item.id)==="58"),
          walkTheLine:movie.entries.some(item=>String(item.id)==="69"),
          marsAttacks:movie.entries.some(item=>String(item.id)==="75"),
          leonProfessional:movie.entries.some(item=>String(item.id)==="101"),
          piratesBlackPearl:movie.entries.some(item=>String(item.id)==="22"),
          genieMakeAWish:tv.entries.some(item=>String(item.id)==="228689"),
          remarriedEmpress:tv.entries.some(item=>String(item.id)==="279246"),
          yuYuHakushoLiveAction:tv.entries.some(item=>String(item.id)==="121659"),
          noTailToTell:doramasFlix.entries.some(item=>String(item.id)==="270420")&&!seriesIds.has("270420")
        },samples:{tv:tv.entries.slice(0,5).map(item=>({id:item.id,title:item.title,year:item.year,language:item.original_language})),
          movie:movie.entries.slice(0,5).map(item=>({id:item.id,title:item.title,year:item.year,language:item.original_language}))}});
      }catch(error){return Response.json({ok:false,error:error instanceof Error?error.message:"Mapping health failed"},{status:503});}
    }
    if(request.method==="GET"&&url.pathname==="/certification-health"){
      const labels=["전체관람가","12세이상관람가","15세이상관람가","PG12","R15+","13+","18+","普遍级","适合所有年龄","儿童不宜"];
      const recognized=Object.fromEntries(labels.map(label=>[label,certificationAge(label)]));
      const make=(country,rating)=>({iso_3166_1:country,rating});
      const precedence={
        canadaFirst:preferredCertificationEntries("tv",{content_ratings:{results:[make("CA","12"),make("ES","18"),make("KR","19")]}}),
        koreaAfterSpain:preferredCertificationEntries("tv",{content_ratings:{results:[make("CA","unknown"),make("ES","unknown"),make("KR","15세이상관람가"),make("TR","18+")]}}),
        turkeyFallback:preferredCertificationEntries("tv",{content_ratings:{results:[make("CA","unknown"),make("ES","unknown"),make("KR","unknown"),make("TR","18+")]}}),
        japanBeforeChina:preferredCertificationEntries("tv",{content_ratings:{results:[make("JP","R15+"),make("CN","18+")]}}),
        chinaFallback:preferredCertificationEntries("tv",{content_ratings:{results:[make("CN","儿童不宜")]}})
      };
      return Response.json({ok:true,recognized,precedence,floorChecks:{
        allAgesRejected:!passesCertificationFloor(["0"],13,99,false),
        unknownRejected:!passesCertificationFloor(["unrecognized"],13,99,false),
        minimumAccepted:passesCertificationFloor(["13+"],13,99,false),
        belowMinimumRejected:!passesCertificationFloor(["12+"],13,99,false)
      }});
    }
    if(request.method==="GET"&&url.pathname==="/language-reactor-health"){
      try{
        const [tv,movie]=await Promise.all([
          loadLanguageReactorTmdbMap("tv",env),
          loadLanguageReactorTmdbMap("movie",env)
        ]);
        const find=(entries,title)=>entries.find(item=>normalizeTitle(item.sourceTitle||item.title)===normalizeTitle(title))||null;
        return Response.json({ok:true,source:"Language Reactor Netflix Spanish-dubbed catalogue",
          sourceUrl:"https://www.languagereactor.com/c/es/st/t_st_br_seriesSciFi_dubbed_es",
          country:"ES",dubLanguage:"es",
          counts:{
            tv:{snapshot:Number(tv.snapshotCount||0),mapped:Number(tv.mappedCount||tv.entries?.length||0),unmatched:Number(tv.unmatchedCount||0),requestFailures:Number(tv.requestFailureCount||0),
              mappingMethodCounts:tv.mappingMethodCounts||{}},
            movie:{snapshot:Number(movie.snapshotCount||0),mapped:Number(movie.mappedCount||movie.entries?.length||0),unmatched:Number(movie.unmatchedCount||0),requestFailures:Number(movie.requestFailureCount||0),
              mappingMethodCounts:movie.mappingMethodCounts||{}}
          },
          knownMatches:{
            darkTv:find(tv.entries||[],"Dark"),
            squidGameTv:find(tv.entries||[],"Squid Game"),
            myDemonTv:find(tv.entries||[],"My Demon"),
            theGloryTv:find(tv.entries||[],"The Glory"),
            thePlaylistTv:find(tv.entries||[],"The Playlist"),
            theGiftTv:find(tv.entries||[],"The Gift"),
            thaiCaveRescueTv:find(tv.entries||[],"Thai Cave Rescue"),
            kohrraTv:find(tv.entries||[],"Kohrra"),
            parasiteMovie:find(movie.entries||[],"Parasite"),
            allQuietMovie:find(movie.entries||[],"All Quiet on the Western Front"),
            firstTheyKilledMyFatherMovie:find(movie.entries||[],"First They Killed My Father"),
            anujaMovie:find(movie.entries||[],"Anuja"),
            anikulapoMovie:find(movie.entries||[],"Aníkúlápó"),
            elesinObaMovie:find(movie.entries||[],"Elesin Oba"),
            houseOfGaaMovie:find(movie.entries||[],"House of Ga'a")
          },
          samples:{
            tv:(tv.entries||[]).slice(0,8).map(item=>({id:item.id,title:item.sourceTitle,language:item.original_language,year:item.year})),
            movie:(movie.entries||[]).slice(0,8).map(item=>({id:item.id,title:item.sourceTitle,language:item.original_language,year:item.year}))
          }
        });
      }catch(error){return Response.json({ok:false,error:error instanceof Error?error.message:"Language Reactor health check failed"},{status:503});}
    }
    if(request.method==="GET"&&url.pathname==="/seriesyonkis-health"){
      try{
        const [tv,movie,seriesYonkisMap,languageReactorMap]=await Promise.all([
          loadSeriesYonkisCatalogue("tv",env),
          loadSeriesYonkisCatalogue("movie",env),
          loadSeriesYonkisTmdbMap("tv",env),
          loadLanguageReactorTmdbMap("tv",env)
        ]);
        const squidSeriesYonkis=seriesYonkisMap.entries?.find(item=>String(item.id)==="93405")||null;
        const squidLanguageReactor=languageReactorMap.entries?.find(item=>String(item.id)==="93405")||null;
        const squidGameGenreMerge=squidSeriesYonkis
          ?mergeLanguageReactorGenreMetadata({...squidSeriesYonkis,seriesyonkisMapped:true},squidLanguageReactor)
          :null;
        const [darkDetails,gladiatorDetails,heroDetails,noTailDetails,myDemonDetails,kDramaDetails]=await Promise.all([
          tmdbDetails("tv",70523,env),
          tmdbDetails("movie",98,env),
          tmdbDetails("movie",79,env),
          tmdbDetails("tv",270420,env),
          tmdbDetails("tv",218539,env),
          Promise.all([99966,96648,93846,228689,279246,121659].map(id=>tmdbDetails("tv",id,env)))
        ]);
        const [dark,gladiator,hero]=await Promise.all([
          hasSpanishDub("tv",{...darkDetails,id:70523},env),
          hasSpanishDub("movie",{...gladiatorDetails,id:98},env),
          hasSpanishDub("movie",{...heroDetails,id:79},env)
        ]);
        const darkEligibility=await evaluate({
          ...darkDetails,id:70523,genre_ids:(darkDetails.genres||[]).map(g=>g.id),
          first_air_date:darkDetails.first_air_date,origin_country:darkDetails.origin_country,seriesyonkisMapped:true
        },"tv",env,[],["US","GB","CA","AU","MX","ES","AR","CU"],["en","es"],[],"US",13,99,false,20,false);
        const darkProbe=await scanSeriesYonkis({
          params:"sort_by=first_air_date.asc&first_air_date.gte=2017-12-01&first_air_date.lte=2017-12-01&vote_average.gte=6",
          page:1,countryInclude:["US","GB","CA","AU","MX","ES","AR","CU"],countryExclude:[],
          languageInclude:["en","es"],languageExclude:[],certCountry:"US",minAgeRating:13,maxAgeRating:99,
          hideAllAges:false,minRuntime:20,ignoreLanguage:false
        },"tv",env);
        const darkReturned=Array.isArray(darkProbe.results)&&darkProbe.results.some(item=>String(item.id)==="70523");
        const noTailEligibility=noTailDetails?await evaluate({
          ...noTailDetails,id:270420,genre_ids:(noTailDetails.genres||[]).map(g=>g.id),
          first_air_date:noTailDetails.first_air_date,origin_country:noTailDetails.origin_country,
          seriesyonkisMapped:false,doramasflixMapped:true
        },"tv",env,[],["US","GB","CA","AU","MX","ES","AR","CU"],["en","es"],[],"US",13,99,false,20,false):null;
        const myDemonEligibility=myDemonDetails?await evaluate({
          ...myDemonDetails,id:218539,genre_ids:(myDemonDetails.genres||[]).map(g=>g.id),
          first_air_date:myDemonDetails.first_air_date,origin_country:myDemonDetails.origin_country,
          languageReactorMapped:true
        },"tv",env,[],["US","GB","CA","AU","MX","ES","AR","CU"],["en","es"],[],"US",13,99,false,20,false):null;
        const myDemonRuntimeValues=myDemonDetails?await tvEpisodeRuntimeValues(218539,myDemonDetails,env):[];
        const kDramaIds=[99966,96648,93846,228689,279246,121659];
        const kDramaDiagnostics=await Promise.all(kDramaDetails.map(async(details,index)=>{
          const id=kDramaIds[index];
          if(!details) return {id,found:false,eligible:false};
          const eligibility=await evaluate({...details,id,genre_ids:(details.genres||[]).map(g=>g.id),
            first_air_date:details.first_air_date,origin_country:details.origin_country,seriesyonkisMapped:true},
            "tv",env,[],["US","GB","CA","AU","MX","ES","AR","CU"],["en","es"],[],"US",13,99,false,20,false);
          const ratingEntries=preferredCertificationEntries("tv",details,"US");
          const runtimeValues=await tvEpisodeRuntimeValues(id,details,env);
          return {id,name:details.name,found:true,eligible:eligibility.eligible,reason:eligibility.rejectionReason||null,
            ratingEntries,ageAllowed:passesCertificationFloor(ratingEntries,13,99,false),runtimeValues,
            genres:(details.genres||[]).map(g=>g.id),language:details.original_language,countries:details.origin_country,
            companies:(details.production_companies||[]).map(c=>c.name)};
        }));
        return Response.json({ok:true,source:"SeriesYonkis",counts:{tv:tv.length,movies:movie.length},
          squidGameGenreMerge:squidGameGenreMerge?{
            seriesYonkisMapped:squidGameGenreMerge.seriesyonkisMapped,
            languageReactorMapped:squidGameGenreMerge.languageReactorMapped,
            sourceGenres:squidGameGenreMerge.languageReactorGenres||[],
            sourceGenreIds:languageReactorSourceGenreIds(squidGameGenreMerge),
            tmdbGenreIds:squidGameGenreMerge.genre_ids||[]
          }:null,
          knownMatches:{darkTv:dark,gladiatorMovie:gladiator,foreignLanguageHeroMovie:hero},
          darkEligibility,darkReturned,darkProbeCount:darkProbe.results?.length||0,
          noTailEligibility,
          myDemonDiagnostics:{
            mapped:!!myDemonDetails,eligibility:myDemonEligibility,
            originalLanguage:myDemonDetails?.original_language,firstAirDate:myDemonDetails?.first_air_date,
            voteAverage:myDemonDetails?.vote_average,genres:(myDemonDetails?.genres||[]).map(g=>({id:g.id,name:g.name})),
            originCountry:myDemonDetails?.origin_country,
            productionCountries:(myDemonDetails?.production_countries||[]).map(c=>c.iso_3166_1),
            productionCompanies:(myDemonDetails?.production_companies||[]).map(c=>c.name),
            certifications:(myDemonDetails?.content_ratings?.results||[]).filter(x=>["US","ES","KR"].includes(x.iso_3166_1)),
            episodeRunTime:myDemonDetails?.episode_run_time,runtimeValues:myDemonRuntimeValues
          },
          kDramaDiagnostics,
          darkDiagnostics:{language:darkDetails.original_language,countries:darkDetails.origin_country,
            companies:(darkDetails.production_companies||[]).map(c=>c.name),genres:(darkDetails.genres||[]).map(g=>({id:g.id,name:g.name})),runtimes:darkDetails.episode_run_time,
            ratings:(darkDetails.content_ratings?.results||[]).filter(x=>["US","DE"].includes(x.iso_3166_1))},
          samples:{tv:tv.slice(0,12).map(x=>x.normalized),movies:movie.slice(0,12).map(x=>x.normalized)}});
      }catch(error){return Response.json({ok:false,error:error instanceof Error?error.message:"SeriesYonkis check failed"},{status:502});}
    }

    if(request.method!=="POST") return Response.json({error:"Method not allowed"},{status:405});
    let body;try{body=await request.json();}catch{return Response.json({error:"Invalid JSON"},{status:400});}
    const media=body.media==="movie"?"movie":"tv";
    if(!env.TMDB_API_KEY)return Response.json({error:"TMDB_API_KEY secret is missing."},{status:500});
    if(url.pathname==="/search-title") {
      const query=String(body.query||"").trim();
      if(!query||query.length>200) return Response.json({error:"A title query between 1 and 200 characters is required."},{status:400});
      const requestedMedia=new Set((Array.isArray(body.mediaTypes)?body.mediaTypes:["movie","tv"])
        .map(value=>String(value).toLowerCase()).filter(value=>value==="movie"||value==="tv"));
      if(!requestedMedia.size) return Response.json({acceptedIds:[],results:[],checked:0});
      const searchCacheKey=normalizeTitle(query)+"|"+[...requestedMedia].sort().join(",")+"|"+JSON.stringify(body.filters||{});
      const cachedSearch=searchTitleCache.get(searchCacheKey);
      if(cachedSearch&&cachedSearch.expires>Date.now()) return Response.json(cachedSearch.value,
        {headers:{"cache-control":"public, max-age=60","access-control-allow-origin":"*"}});
      // All three catalogues are Spanish-dub evidence sources. SeriesYonkis
      // and Language Reactor cover both media types; DoramasFlix is TV-only.
      // Keep native English/Spanish TMDB titles eligible independently.
      const mappingByMedia=await Promise.all([...requestedMedia].map(async media=>{
        const [seriesYonkis,languageReactor,doramasFlix]=await Promise.all([
          loadSeriesYonkisTmdbMap(media,env),
          loadLanguageReactorTmdbMap(media,env),
          media==="tv"?loadDoramasFlixTmdbMap(env):Promise.resolve({entries:[]})
        ]);
        const flags=new Map();
        for(const item of seriesYonkis.entries||[]) flags.set(String(item.id),{seriesyonkisMapped:true});
        for(const item of doramasFlix.entries||[]) flags.set(String(item.id),{...(flags.get(String(item.id))||{}),doramasflixMapped:true});
        for(const item of languageReactor.entries||[]) flags.set(String(item.id),{...(flags.get(String(item.id))||{}),languageReactorMapped:true});
        return [media,flags];
      }));
      const mappedByMedia=new Map(mappingByMedia);
      const acceptedIds=[];
      const acceptedResults=[];
      let checked=0;
      let totalPages=1;
      for(let page=1;page<=Math.min(5,totalPages);page++){
        const searchURL=new URL("https://api.themoviedb.org/3/search/multi");
        searchURL.searchParams.set("api_key",env.TMDB_API_KEY);
        searchURL.searchParams.set("query",query);
        searchURL.searchParams.set("include_adult","false");
        searchURL.searchParams.set("page",String(page));
        const response=await fetch(searchURL,{headers:{accept:"application/json"},signal:AbortSignal.timeout(12_000)});
        if(!response.ok) return Response.json({error:"TMDB title search HTTP "+response.status},{status:502});
        const payload=await response.json();
        totalPages=Math.max(1,Math.min(5,Number(payload.total_pages)||1));
        for(const item of Array.isArray(payload.results)?payload.results:[]){
          const media=String(item.media_type||"").toLowerCase();
          if(!requestedMedia.has(media)||!item.id) continue;
          checked++;
          const native=["en","es"].includes(normalizeLanguage(item.original_language));
          const sourceFlags=mappedByMedia.get(media)?.get(String(item.id))||{};
          if(!native&&!Object.keys(sourceFlags).length) continue;
          // Title search is deliberately independent of browse-only genre,
          // rating, origin-country and certification-age preferences.
          // Keep the non-browse release-year/runtime checks and EN/ES audio gate.
          const minYear=Math.max(1994,Number(body.filters?.minimumYear??body.filters?.yearFrom)||1994);
          const date=String(media==="movie"?item.release_date||"":item.first_air_date||"");
          const year=Number(date.slice(0,4))||0;
          if(year<minYear) continue;
          const includedYears=(body.filters?.yearInclude||[]).map(Number).filter(Number.isFinite);
          const excludedYears=(body.filters?.yearExclude||[]).map(Number).filter(Number.isFinite);
          if(includedYears.length&&!includedYears.includes(year)) continue;
          if(excludedYears.includes(year)) continue;
          const details=await tmdbDetails(media,item.id,env);
          if(!details) continue;
          const verdict=await evaluate(
            {...item,...sourceFlags},media,env,
            [],[],body.filters?.languageInclude||["en","es"],body.filters?.languageExclude||[],
            "US",0,99,false,Math.max(20,Number(body.filters?.minRuntime)||20),false,details
          );
          if(!verdict.eligible) continue;
          const normalized=normalizeMappedBrowseResult({...item,...sourceFlags},details,media);
          acceptedIds.push(media+":"+String(item.id));
          acceptedResults.push(normalized);
        }
      }
      const responseBody={acceptedIds:[...new Set(acceptedIds)],results:acceptedResults,checked,pagesScanned:Math.min(5,totalPages)};
      searchTitleCache.set(searchCacheKey,{value:responseBody,expires:Date.now()+3*60*1000});
      if(searchTitleCache.size>200) for(const [key,value] of searchTitleCache) if(value.expires<=Date.now()) searchTitleCache.delete(key);
      return Response.json(responseBody,
        {headers:{"cache-control":"public, max-age=60","access-control-allow-origin":"*"}});
    }
    if(url.pathname==="/search-verify") {
      const items=Array.isArray(body.items)?body.items:[];
      if(items.length>100) return Response.json({error:"Search verification accepts at most 100 candidates."},{status:400});
      const [seriesYonkis,doramasFlix,languageReactor]=await Promise.all([
        loadSeriesYonkisTmdbMap(media,env),
        media==="tv"?loadDoramasFlixTmdbMap(env):Promise.resolve({entries:[]}),
        loadLanguageReactorTmdbMap(media,env)
      ]);
      const seriesYonkisIDs=new Set((seriesYonkis.entries||[]).map(item=>String(item.id)));
      const doramasFlixIDs=new Set((doramasFlix.entries||[]).map(item=>String(item.id)));
      const languageReactorIDs=new Set((languageReactor.entries||[]).map(item=>String(item.id)));
      const mappedIDs=new Set([...seriesYonkisIDs,...doramasFlixIDs,...languageReactorIDs]);
      const acceptedIDs=[];
      for(const item of items) {
        const id=String(item?.id||"");
        if(!id) continue;
        const native=["en","es"].includes(normalizeLanguage(item.original_language));
        if(native||mappedIDs.has(id)) acceptedIDs.push(id);
      }
      const mappedOnly=items.filter(item=>!["en","es"].includes(normalizeLanguage(item?.original_language)));
      return Response.json({acceptedIds:[...new Set(acceptedIDs)],checked:items.length,
        nativeAccepted:items.filter(item=>["en","es"].includes(normalizeLanguage(item?.original_language))).length,
        seriesYonkisAccepted:mappedOnly.filter(item=>seriesYonkisIDs.has(String(item?.id||""))).length,
        doramasFlixAccepted:mappedOnly.filter(item=>doramasFlixIDs.has(String(item?.id||""))).length,
        languageReactorAccepted:mappedOnly.filter(item=>languageReactorIDs.has(String(item?.id||""))).length},
        {headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
    }
    if(url.pathname==="/scan-page"||url.pathname==="/scan-pages") {
      const requested=Array.isArray(body.pages)?body.pages:[body.page];
      const pages=requested.map(value=>Math.max(1,Math.min(500,Number(value)||1)));
      if(!pages.length||pages.length>2)return Response.json({error:"Scan batches must contain 1-2 pages."},{status:400});
      const pageResults=[];
      for(const page of pages) {
        const params=new URLSearchParams(String(body.params||""));
        params.set("page",String(page));
        params.set("api_key",env.TMDB_API_KEY);
        if(body.country) params.set("with_origin_country",String(body.country).toUpperCase());
        else params.delete("with_origin_country");
        if(body.year!==undefined&&body.year!==null){
          const dateField=media==="movie"?"primary_release_date":"first_air_date";
          params.set(dateField+".gte",String(body.year)+"-01-01");
          params.set(dateField+".lte",String(body.year)+"-12-31");
        }
        params.delete("certification_country");params.delete("certification.gte");
        const discoverUrl=new URL("https://api.themoviedb.org/3/discover/"+media);
        discoverUrl.search=params;
        const response=await fetch(discoverUrl,{headers:{accept:"application/json"},signal:AbortSignal.timeout(20_000)});
        if(!response.ok)return Response.json({error:"TMDB discover HTTP "+response.status},{status:502});
        const data=await response.json();
        const items=Array.isArray(data.results)?data.results:[];
        if(items.length>20)return Response.json({error:"TMDB page exceeded the 20-title shard limit."},{status:502});
        const offset=Math.max(0,Math.min(20,Number(body.offset)||0));
        const limit=Math.max(1,Math.min(20,Number(body.limit)||20));
        const batchItems=items.slice(offset,offset+limit);
        const results=[];
        // Verify two titles at a time inside this single page-level service call.
        // Request pacing remains local to each fetch; no shared global waiter queue.
        const DETAIL_CONCURRENCY=8;
        for(let batchOffset=0;batchOffset<batchItems.length;batchOffset+=DETAIL_CONCURRENCY){
          const batch=await Promise.all(batchItems.slice(batchOffset,batchOffset+DETAIL_CONCURRENCY).map(item=>
            obviouslyAnime(item,media)?{id:String(item.id),eligible:false}:
            evaluate(item,media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.maxAgeRating,body.hideAllAges,body.minRuntime,body.ignoreLanguage)
          ));
          results.push(...batch);
          const failed=batch.filter(v=>v.verificationError);
          if(failed.length){
            // Preserve cursor correctness: never return a successful scan page
            // after silently skipping titles whose eligibility could not be
            // verified. The outer scanner retries this exact page.
            return Response.json({
              error:"TMDB title verification failed; retry the same scan page.",
              retryable:true,
              failedIds:failed.map(v=>v.id),
              failures:failed.slice(0,5).map(v=>({id:v.id,error:v.error}))
            },{status:503,headers:{"cache-control":"no-store","access-control-allow-origin":"*","retry-after":"4"}});
          }
        }
        const eligibleIds=new Set(results.filter(v=>v.eligible).map(v=>String(v.id)));
        const seriesYonkisChecks=results.filter(v=>v.seriesYonkisChecked).length;
        const seriesYonkisMatches=results.filter(v=>v.seriesYonkisMatched).length;
        const sortField=String(params.get("sort_by")||"popularity.desc").split(".")[0];
        const boundaryField=sortField==="primary_release_date"?"release_date":sortField;
        // Be conservative at page boundaries. TMDB can return equal-sort
        // values in a different tie order across discover pages/country shards;
        // using only the final item can incorrectly declare a shard exhausted
        // while a later page still contains values that belong before our cutoff.
        const boundaryValues=items.map(item=>item[boundaryField]??(boundaryField==="title"?item.name:boundaryField==="name"?item.title:null))
          .filter(value=>value!==null&&value!==undefined&&value!=="");
        const sortBoundary=boundaryValues.length
          ?boundaryValues.reduce((best,value)=>{
            const comparison=typeof best==="number"&&typeof value==="number"?value-best:String(value).localeCompare(String(best),undefined,{sensitivity:"base"});
            return sortDirectionForBoundary(params.get("sort_by"))==="desc"
              ?(comparison<0?value:best)
              :(comparison>0?value:best);
          })
          :null;
        pageResults.push({page,total_pages:data.total_pages,total_results:data.total_results,sortBoundary,seriesYonkisChecks,seriesYonkisMatches,
          results:batchItems.filter(item=>eligibleIds.has(String(item.id)))});
      }
      return Response.json({pages:pageResults},{headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
    }
    if(url.pathname==="/scan-seriesyonkis"){
      try{
        const result=await scanSeriesYonkis(body,media,env);
        if(result.error) return Response.json(result,{status:503,headers:{"cache-control":"no-store","retry-after":"4"}});
        return Response.json(result,{headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
      }catch(error){
        return Response.json({error:error instanceof Error?error.message:"SeriesYonkis scan failed"},{status:502});
      }
    }
    if(url.pathname!=="/batch") return Response.json({error:"Not found"},{status:404});
    if(!Array.isArray(body.items)||body.items.length>20)return Response.json({error:"Batch must contain 1-20 titles."},{status:400});
    const results=await Promise.all(body.items.map(item=>evaluate(item,media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.maxAgeRating,body.hideAllAges,body.minRuntime,body.ignoreLanguage)));
    return Response.json({results},{headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
  }
};
