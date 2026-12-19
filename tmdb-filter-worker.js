const CACHE_TTL=6*60*60*1000;
const cache=new Map();
const spanishAudioCache=new Map();
const SPANISH_AUDIO_TTL=12*60*60*1000;
function normalizeLanguage(v){return String(v||"").trim().toLowerCase().replace("_","-").split("-")[0];}
function normalizeTitle(v){return String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();}
async function tmdbDetails(media,id,env){
  const key=media+":"+id,cached=cache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.value;
  const url=new URL("https://api.themoviedb.org/3/"+media+"/"+id);
  url.searchParams.set("api_key",env.TMDB_API_KEY);
  url.searchParams.set("append_to_response",media==="tv"?"keywords,content_ratings":"keywords,release_dates");
  let lastError=null;
  for(let attempt=0;attempt<2;attempt++){
    try{
      const response=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(5000),cf:{cacheEverything:true,cacheTtl:86400}});
      if(!response.ok){
        lastError=new Error("TMDB detail HTTP "+response.status);
        if(response.status!==429&&response.status<500) throw lastError;
        const retryAfter=Number(response.headers.get("Retry-After")||0);
        if(attempt===0) await new Promise(resolve=>setTimeout(resolve,retryAfter>0?Math.min(1500,retryAfter*1000):300));
        continue;
      }
      const value=await response.json();
      cache.set(key,{value,expires:Date.now()+CACHE_TTL});
      return value;
    }catch(error){
      lastError=error instanceof Error?error:new Error(String(error));
      if(attempt===0) await new Promise(resolve=>setTimeout(resolve,300));
    }
  }
  throw lastError||new Error("TMDB detail request failed after retry");
}
function hasSpanishAudioInOptions(optionsByCountry){
  if(!optionsByCountry||typeof optionsByCountry!=="object") return false;
  for(const options of Object.values(optionsByCountry)){
    if(!Array.isArray(options)) continue;
    for(const option of options){
      // Only audio tracks count; subtitle languages never qualify.
      for(const audio of Array.isArray(option?.audios)?option.audios:[]){
        const language=String(audio?.language||"").trim().toLowerCase();
        if(language==="spa"||language==="es") return true;
      }
    }
  }
  return false;
}
function hasSpanishAudioInShow(show){
  if(hasSpanishAudioInOptions(show?.streamingOptions)) return true;
  for(const season of Array.isArray(show?.seasons)?show.seasons:[]){
    if(hasSpanishAudioInOptions(season?.streamingOptions)) return true;
    for(const episode of Array.isArray(season?.episodes)?season.episodes:[]){
      if(hasSpanishAudioInOptions(episode?.streamingOptions)) return true;
    }
  }
  return false;
}
async function hasSpanishDub(media,item,env){
  const key=media+":"+String(item.id);
  const cached=spanishAudioCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.available;
  const apiKey=String(env.MOVIE_OF_THE_NIGHT_API_KEY||"").trim();
  if(!apiKey) return false;
  try{
    const type=media==="tv"?"tv":"movie";
    const url=new URL("https://api.movieofthenight.com/v4/shows/"+type+"/"+encodeURIComponent(String(item.id)));
    if(media==="tv") url.searchParams.set("series_granularity","season");
    const response=await fetch(url,{
      headers:{"X-API-Key":apiKey,accept:"application/json"},
      signal:AbortSignal.timeout(7000),
      cf:{cacheEverything:true,cacheTtl:21600}
    });
    if(response.status===404){
      spanishAudioCache.set(key,{available:false,expires:Date.now()+60*60*1000});
      return false;
    }
    if(!response.ok) throw new Error("Movie of the Night API HTTP "+response.status);
    const show=await response.json();
    const available=hasSpanishAudioInShow(show);
    spanishAudioCache.set(key,{available,expires:Date.now()+(available?SPANISH_AUDIO_TTL:60*60*1000)});
    return available;
  }catch{
    spanishAudioCache.set(key,{available:false,expires:Date.now()+60*1000});
    return false;
  }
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
    // TMDB details when Movie of the Night cannot verify the Spanish-dub exception.
    const needsEarlySpanishAudio=spanishAllowed&&(!nativeAllowedFromItem||(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry));
    const earlySpanishAudio=needsEarlySpanishAudio?await hasSpanishDub(media,item,env):false;
    if(!nativeAllowedFromItem&&!earlySpanishAudio) return {id:String(item.id),eligible:false};
    if(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry&&!earlySpanishAudio) return {id:String(item.id),eligible:false};
    const details=await tmdbDetails(media,item.id,env);
    const origin=normalizeLanguage(details.original_language||item.original_language);
    const countries=[...itemCountries,...(details.production_countries||[]).map(c=>String(c.iso_3166_1||"").toUpperCase())];
    const countryBlocked=countries.some(c=>(countryExclude||[]).map(x=>String(x).toUpperCase()).includes(c));
    const nativeAllowed=!!ignoreLanguage||(included.includes(origin)&&!excluded.includes(origin));
    const spanishAudio=earlySpanishAudio;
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
    const ageAllowed=selectedRating===undefined||selectedRating>=Number(minAgeRating||13);
    const runtimeValues=media==="tv"?(details.episode_run_time||[]):[details.runtime];
    const runtimeAllowed=!runtimeValues.length||runtimeValues.some(value=>Number(value)>=Number(minRuntime||20));
    const isOfficial=official(details), anime=isAnime(item,details,media);
    const eligible=isOfficial&&!anime&&!countryBlocked&&countryAllowed&&(nativeAllowed||spanishAudio)&&ageAllowed&&runtimeAllowed;
    return {id:String(item.id),eligible};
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
        const response=await fetch(discoverUrl,{headers:{accept:"application/json"},signal:AbortSignal.timeout(4500)});
        if(!response.ok)return Response.json({error:"TMDB discover HTTP "+response.status},{status:502});
        const data=await response.json();
        const items=Array.isArray(data.results)?data.results:[];
        if(items.length>20)return Response.json({error:"TMDB page exceeded the 20-title shard limit."},{status:502});
        const results=[];
      // Bound detail/Movie of the Night fan-out per shard. Twelve page shards can run
      // together without flooding TMDB with hundreds of simultaneous requests.
      for(let offset=0;offset<items.length;offset+=9){
        const batch=await Promise.all(items.slice(offset,offset+9).map(item=>
          obviouslyAnime(item,media)?{id:String(item.id),eligible:false}:
          evaluate(item,media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.minRuntime,body.ignoreLanguage)
        ));
        results.push(...batch);
      }
        const eligibleIds=new Set(results.filter(v=>v.eligible).map(v=>String(v.id)));
        return Response.json({page,total_pages:data.total_pages,total_results:data.total_results,
          results:items.filter(item=>eligibleIds.has(String(item.id)))},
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
