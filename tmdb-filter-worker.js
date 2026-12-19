const CACHE_TTL=6*60*60*1000;
const cache=new Map();
const spanishAudioCache=new Map();
const SPANISH_AUDIO_TTL=6*60*60*1000;
const seriesYonkisCatalogueCache=new Map();
const seriesYonkisCatalogueLoads=new Map();
const seriesYonkisEdgeCache=globalThis.caches?.default;
const SERIESYONKIS_TTL=12*60*60*1000;
function normalizeTitle(v){return String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();}
function normalizeLanguage(v){return String(v||"").trim().toLowerCase().replace(/_/g,"-").split("-")[0];}
function seriesYonkisSitemapUrl(value){
  try{return new URL(value).hostname==="seriesyonkis.cx"?value:null;}catch{return null;}
}
async function loadSeriesYonkisCatalogue(media){
  const key=media==="movie"?"movie":"tv";
  const cached=seriesYonkisCatalogueCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.entries;
  const pending=seriesYonkisCatalogueLoads.get(key);
  if(pending) return pending;
  const edgeKey=new Request("https://tmdb-filter.internal/__seriesyonkis_catalogue/"+key);
  const load=(async()=>{
    if(seriesYonkisEdgeCache){
      try{
        const hit=await seriesYonkisEdgeCache.match(edgeKey);
        if(hit){
          const entries=await hit.json();
          if(Array.isArray(entries)&&entries.length){
            seriesYonkisCatalogueCache.set(key,{entries,expires:Date.now()+SERIESYONKIS_TTL});
            return entries;
          }
        }
      }catch{/* Edge cache is an optimization; load the public sitemaps below. */}
    }
    const headers={accept:"application/xml,text/xml,text/plain","user-agent":"Mozilla/5.0 Eclipse catalogue metadata checker"};
    const indexResponse=await fetch("https://seriesyonkis.cx/sitemap_index.xml",{
      headers,signal:AbortSignal.timeout(10000),cf:{cacheEverything:true,cacheTtl:21600}
    });
    if(!indexResponse.ok) throw new Error("SeriesYonkis sitemap index HTTP "+indexResponse.status);
    const indexXml=await indexResponse.text();
    const prefix=key==="movie"?"movies-sitemap":"tvshows-sitemap";
    const sitemapUrls=[...indexXml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)]
      .map(match=>seriesYonkisSitemapUrl(match[1].trim()))
      .filter(Boolean)
      .filter(value=>new RegExp("/"+prefix+"\\d*\\.xml$","i").test(new URL(value).pathname));
    if(!sitemapUrls.length) throw new Error("No SeriesYonkis "+key+" catalogues found in sitemap index");
    const pages=await Promise.all(sitemapUrls.map(async sitemapUrl=>{
      const response=await fetch(sitemapUrl,{headers,signal:AbortSignal.timeout(12000),cf:{cacheEverything:true,cacheTtl:21600}});
      if(!response.ok) throw new Error("SeriesYonkis sitemap HTTP "+response.status);
      return response.text();
    }));
    const entries=[];
    for(const xml of pages){
      for(const match of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)){
        try{
          const url=new URL(match[1].trim());
          if(url.hostname!=="seriesyonkis.cx") continue;
          const pathParts=url.pathname.split("/").filter(Boolean);
          const slug=decodeURIComponent(pathParts[pathParts.length-1]||"").replace(/\/$/,"");
          const yearMatch=slug.match(/-(19\d{2}|20\d{2})$/);
          const baseSlug=yearMatch?slug.slice(0,-5):slug;
          const normalized=normalizeTitle(baseSlug.replace(/-/g," "));
          if(normalized) entries.push({normalized,year:yearMatch?Number(yearMatch[1]):null});
        }catch{/* Ignore malformed sitemap entries. */}
      }
    }
    const unique=[...new Map(entries.map(entry=>[entry.normalized+":"+(entry.year||""),entry])).values()];
    if(!unique.length) throw new Error("SeriesYonkis "+key+" sitemap catalogue was empty");
    seriesYonkisCatalogueCache.set(key,{entries:unique,expires:Date.now()+SERIESYONKIS_TTL});
    if(seriesYonkisEdgeCache){
      const response=new Response(JSON.stringify(unique),{headers:{"content-type":"application/json","cache-control":"public, max-age=43200"}});
      await seriesYonkisEdgeCache.put(edgeKey,response).catch(()=>{});
    }
    return unique;
  })();
  seriesYonkisCatalogueLoads.set(key,load);
  try{return await load;}finally{if(seriesYonkisCatalogueLoads.get(key)===load)seriesYonkisCatalogueLoads.delete(key);}
}
async function hasSpanishDub(media,item){
  const key=media+":"+String(item.id);
  const cached=spanishAudioCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.available;
  try{
    const translations=Array.isArray(item.translations?.translations)?item.translations.translations:[];
    const names=[item.title,item.name,item.original_title,item.original_name,...translations.map(t=>t.data?.title||t.data?.name)]
      .filter(Boolean).map(normalizeTitle).filter(Boolean);
    const nameSet=new Set(names);
    const date=String(item.release_date||item.first_air_date||"").slice(0,4);
    const year=date&&/^\d{4}$/.test(date)?Number(date):null;
    const entries=await loadSeriesYonkisCatalogue(media);
    const available=entries.some(entry=>nameSet.has(entry.normalized)&&
      (!entry.year||!year||Math.abs(entry.year-year)<=1));
    spanishAudioCache.set(key,{available,expires:Date.now()+(available?SERIESYONKIS_TTL:60*60*1000)});
    return available;
  }catch{
    spanishAudioCache.set(key,{available:false,expires:Date.now()+60*1000});
    return false;
  }
}
const detailsCache=new Map();
async function tmdbDetails(media,id,env){
  const cacheKey=media+":"+String(id);
  const cached=detailsCache.get(cacheKey);
  if(cached&&cached.expires>Date.now()) return cached.value;
  const append=media==="tv"?"content_ratings,keywords,translations":"release_dates,keywords,translations";
  const url=new URL("https://api.themoviedb.org/3/"+media+"/"+encodeURIComponent(String(id)));
  url.searchParams.set("api_key",env.TMDB_API_KEY);
  url.searchParams.set("append_to_response",append);
  let lastError;
  for(let attempt=0;attempt<2;attempt++){
    try{
      const response=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(10000)});
      const text=await response.text();
      if(!response.ok){
        lastError=new Error("TMDB details HTTP "+response.status+": "+text.slice(0,200));
        if(response.status!==429&&response.status<500) throw lastError;
      }else{
        const details=JSON.parse(text);
        detailsCache.set(cacheKey,{value:details,expires:Date.now()+CACHE_TTL});
        return details;
      }
    }catch(error){
      lastError=error instanceof Error?error:new Error(String(error));
      if(lastError.message.startsWith("TMDB details HTTP ")&&!/HTTP (429|5\\d\\d):/.test(lastError.message)) throw lastError;
    }
    if(attempt<1) await new Promise(resolve=>setTimeout(resolve,400*Math.pow(2,attempt)));
  }
  throw lastError||new Error("TMDB details request failed");
}
const seasonRuntimeCache=new Map();
async function tvEpisodeRuntimeValues(id,details,env){
  const direct=Array.isArray(details.episode_run_time)?details.episode_run_time.map(Number).filter(x=>Number.isFinite(x)&&x>0):[];
  if(direct.length) return direct;
  const cached=seasonRuntimeCache.get(String(id));
  if(cached&&cached.expires>Date.now()) return cached.values;
  const season=(details.seasons||[]).find(s=>Number(s.season_number)>0&&Number(s.episode_count)>0);
  if(!season){seasonRuntimeCache.set(String(id),{values:[],expires:Date.now()+CACHE_TTL});return [];}
  const url=new URL("https://api.themoviedb.org/3/tv/"+encodeURIComponent(String(id))+"/season/"+encodeURIComponent(String(season.season_number)));
  url.searchParams.set("api_key",env.TMDB_API_KEY);
  let values=[];
  try{
    const response=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(10000)});
    if(response.ok){
      const data=await response.json();
      values=(data.episodes||[]).map(e=>Number(e.runtime)).filter(x=>Number.isFinite(x)&&x>0);
    }
  }catch{/* Unknown episode runtime remains ineligible under the strict minimum. */}
  seasonRuntimeCache.set(String(id),{values,expires:Date.now()+CACHE_TTL});
  return values;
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
  // Japanese origin is read from both TV origin_country and movie production
  // countries. Do not classify all animation as anime: require a Japanese
  // origin/language or explicit anime metadata.
  return animeKeyword || (isAnimation && (origin==="ja"||countries.some(c=>["JP","CN","KR"].includes(c))));
}
async function evaluate(item,media,env,countryExclude,countryInclude,languageInclude,languageExclude,certCountry,minAgeRating,minRuntime,ignoreLanguage){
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
    const details=await tmdbDetails(media,item.id,env);
    const spanishAudio=needsSpanishAudio?await hasSpanishDub(media,{...item,translations:details.translations}):false;
    if(!nativeAllowedFromItem&&!spanishAudio) return {id:String(item.id),eligible:false};
    if(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry&&!spanishAudio) return {id:String(item.id),eligible:false};
    const origin=normalizeLanguage(details.original_language||item.original_language);
    const countries=[...itemCountries,...(details.production_countries||[]).map(c=>String(c.iso_3166_1||"").toUpperCase())];
    const countryBlocked=countries.some(c=>(countryExclude||[]).map(x=>String(x).toUpperCase()).includes(c));
    const nativeAllowed=!!ignoreLanguage||(included.includes(origin)&&!excluded.includes(origin));
    const originInPreferredCountry=countries.some(c=>preferredCountries.includes(c));
    const countryAllowed=!preferredCountries.length||originInPreferredCountry||spanishAudio;
    const ratings=media==="tv"?(details.content_ratings?.results||[]):(details.release_dates?.results||[]);
    const countryOrder=[String(certCountry||"US").toUpperCase(),...countries];
    const ratingEntries=media==="tv"?ratings.map(x=>({country:x.iso_3166_1,rating:x.rating})) :
      ratings.map(x=>({country:x.iso_3166_1,rating:(x.release_dates||[]).map(r=>r.certification).find(Boolean)}));
    const selected=[...countryOrder.map(c=>ratingEntries.find(x=>x.country===c)).filter(Boolean),...ratingEntries];
    const ageMap={ "TV-Y":0,"TV-Y7":7,"TV-G":0,"TV-PG":10,"TV-14":14,"TV-MA":17,
      "G":0,"U":0,"PG":8,"PG-13":13,"12":12,"12A":12,"14A":14,"15":15,"M":15,"MA15+":15,
      "18":18,"18A":18,"R":18,"R18+":18,"NC-17":18,"A":0,"B":12,"B-15":15,"C":18,"D":18,
      "ATP":0,"+13":13,"+16":16,"+18":18,"TP":0,"7":7 };
    const selectedRating=selected.map(x=>ageMap[String(x.rating||"").trim().toUpperCase()]).find(x=>x!==undefined);
    const ageAllowed=selectedRating!==undefined&&selectedRating>=Number(minAgeRating||13);
    const isOfficial=official(details), anime=isAnime(item,details,media);
    const otherwiseEligible=isOfficial&&!anime&&!countryBlocked&&countryAllowed&&(nativeAllowed||spanishAudio)&&ageAllowed;
    if(!otherwiseEligible) return {id:String(item.id),eligible:false};
    // Runtime fallback is the most expensive metadata check. Fetch a main-season
    // episode only after every other eligibility rule has passed.
    const runtimeValues=media==="tv"?await tvEpisodeRuntimeValues(item.id,details,env):[details.runtime];
    const runtimeAllowed=runtimeValues.length>0&&runtimeValues.some(value=>Number(value)>=Number(minRuntime||20));
    return {id:String(item.id),eligible:runtimeAllowed};
  }catch{return {id:String(item.id),eligible:false};}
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
    if(request.method==="GET"&&url.pathname==="/seriesyonkis-health"){
      try{
        const [tv,movie]=await Promise.all([
          loadSeriesYonkisCatalogue("tv"),
          loadSeriesYonkisCatalogue("movie")
        ]);
        const [darkDetails,gladiatorDetails,heroDetails]=await Promise.all([
          tmdbDetails("tv",70523,env),
          tmdbDetails("movie",98,env),
          tmdbDetails("movie",79,env)
        ]);
        const [dark,gladiator,hero]=await Promise.all([
          hasSpanishDub("tv",{...darkDetails,id:70523}),
          hasSpanishDub("movie",{...gladiatorDetails,id:98}),
          hasSpanishDub("movie",{...heroDetails,id:79})
        ]);
        return Response.json({ok:true,source:"SeriesYonkis",counts:{tv:tv.length,movies:movie.length},
          knownMatches:{darkTv:dark,gladiatorMovie:gladiator,foreignLanguageHeroMovie:hero},
          samples:{tv:tv.slice(0,12).map(x=>x.normalized),movies:movie.slice(0,12).map(x=>x.normalized)}});
      }catch(error){return Response.json({ok:false,error:error instanceof Error?error.message:"SeriesYonkis check failed"},{status:502});}
    }

    if(request.method!=="POST") return Response.json({error:"Method not allowed"},{status:405});
    let body;try{body=await request.json();}catch{return Response.json({error:"Invalid JSON"},{status:400});}
    const media=body.media==="movie"?"movie":"tv";
    if(!env.TMDB_API_KEY)return Response.json({error:"TMDB_API_KEY secret is missing."},{status:500});
    if(url.pathname==="/scan-page") {
      const page=Math.max(1,Math.min(500,Number(body.page)||1));
      const params=new URLSearchParams(String(body.params||""));
      params.set("page",String(page));
      params.set("api_key",env.TMDB_API_KEY);
      if(body.country) params.set("with_origin_country",String(body.country).toUpperCase());
      else params.delete("with_origin_country");
      params.delete("certification_country");params.delete("certification.gte");
      const discoverUrl=new URL("https://api.themoviedb.org/3/discover/"+media);
      discoverUrl.search=params;
      try {
        const response=await fetch(discoverUrl,{headers:{accept:"application/json"},signal:AbortSignal.timeout(12_000)});
        if(!response.ok)return Response.json({error:"TMDB discover HTTP "+response.status},{status:502});
        const data=await response.json();
        const items=Array.isArray(data.results)?data.results:[];
        if(items.length>20)return Response.json({error:"TMDB page exceeded the 20-title shard limit."},{status:502});
        const offset=Math.max(0,Math.min(20,Number(body.offset)||0));
        const limit=Math.max(1,Math.min(20,Number(body.limit)||20));
        const batchItems=items.slice(offset,offset+limit);
        const results=[];
      // Keep each 10-title half below the Workers Free external-subrequest ceiling.
      for(let batchOffset=0;batchOffset<batchItems.length;batchOffset+=5){
        const batch=await Promise.all(batchItems.slice(batchOffset,batchOffset+5).map(item=>
          obviouslyAnime(item,media)?{id:String(item.id),eligible:false}:
          evaluate(item,media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.minRuntime,body.ignoreLanguage)
        ));
        results.push(...batch);
      }
        const eligibleIds=new Set(results.filter(v=>v.eligible).map(v=>String(v.id)));
        return Response.json({page,total_pages:data.total_pages,total_results:data.total_results,
          results:batchItems.filter(item=>eligibleIds.has(String(item.id)))},
          {headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
      }catch(error){
        return Response.json({error:error instanceof Error?error.message:"Scan shard failed"},{status:502});
      }
    }
    if(url.pathname!=="/batch") return Response.json({error:"Not found"},{status:404});
    if(!Array.isArray(body.items)||body.items.length>20)return Response.json({error:"Batch must contain 1-20 titles."},{status:400});
    const results=await Promise.all(body.items.map(item=>evaluate(item,media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.minRuntime,body.ignoreLanguage)));
    return Response.json({results},{headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
  }
};
