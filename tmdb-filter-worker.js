const CACHE_TTL=6*60*60*1000;
const cache=new Map();
const repelisCache=new Map();
const REPELIS_TTL=6*60*60*1000;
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
let repelisTvIndexCache=null;
let repelisTvIndexPromise=null;
function repelisIdsFromHtml(html,media){
  const ids=new Set();
  for(const match of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)){
    const href=match[1];
    const idMatch=media==="tv"?href.match(/\/ver-serie\/(\d+)/i):href.match(/\/ver-pelicula\/(\d+)/i);
    if(idMatch) ids.add(String(idMatch[1]));
  }
  return ids;
}
async function fetchRepelisCataloguePage(audio,page){
  const url="https://www1.repelishd.ws/explorar?t=tv&ver="+audio+"&sort=valoracion&page="+page;
  const response=await fetch(url,{
    headers:{accept:"text/html,application/xhtml+xml","user-agent":"Mozilla/5.0 (compatible; EclipseCatalog/1.0)"},
    signal:AbortSignal.timeout(8000),redirect:"follow",
    cf:{cacheEverything:true,cacheTtl:21600}
  });
  if(!response.ok) throw new Error("RepelisHD catalogue HTTP "+response.status);
  const html=(await response.text()).slice(0,2_000_000);
  const pages=Number((html.match(/Página\s+\d+\s+de\s+(\d+)/i)||[])[1]||1);
  return {ids:repelisIdsFromHtml(html,"tv"),pages:Math.max(1,Math.min(12,pages))};
}
async function loadRepelisTvIndex(){
  if(repelisTvIndexCache&&repelisTvIndexCache.expires>Date.now()) return repelisTvIndexCache.ids;
  if(repelisTvIndexPromise) return repelisTvIndexPromise;
  repelisTvIndexPromise=(async()=>{
    try{
      const [latino,castellano]=await Promise.all([
        fetchRepelisCataloguePage("latino",1),
        fetchRepelisCataloguePage("castellano",1)
      ]);
      const jobs=[];
      for(let page=2;page<=latino.pages;page++) jobs.push(fetchRepelisCataloguePage("latino",page));
      for(let page=2;page<=castellano.pages;page++) jobs.push(fetchRepelisCataloguePage("castellano",page));
      const remaining=await Promise.all(jobs);
      const ids=new Set([...latino.ids,...castellano.ids]);
      for(const page of remaining) for(const id of page.ids) ids.add(id);
      if(!ids.size) throw new Error("RepelisHD TV catalogue returned no title IDs");
      repelisTvIndexCache={ids,expires:Date.now()+REPELIS_TTL};
      return ids;
    }catch(error){
      repelisTvIndexCache={ids:new Set(),expires:Date.now()+10*60*1000};
      throw error;
    }finally{
      repelisTvIndexPromise=null;
    }
  })();
  return repelisTvIndexPromise;
}
async function hasRepelisSpanishDub(media,item){
  const key=media+":"+String(item.id);
  if(media==="tv"){
    try{
      const index=await loadRepelisTvIndex();
      if(index.has(String(item.id))) return true;
    }catch{/* use the exact title-page fallback below */}
  }
  const cached=repelisCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.available;
  // TV and movie detail routes use the matching TMDB ID. Either LAT
  // (Latino) or CAS/CAST (Castellano) is sufficient; subtitles alone do not count.
  try{
    const route=media==="tv"?"ver-serie":"ver-pelicula";
    const response=await fetch("https://www1.repelishd.ws/"+route+"/"+encodeURIComponent(String(item.id)),{
      headers:{accept:"text/html,application/xhtml+xml","user-agent":"Mozilla/5.0 (compatible; EclipseCatalog/1.0)"},
      signal:AbortSignal.timeout(6500),redirect:"follow",
      cf:{cacheEverything:true,cacheTtl:21600}
    });
    if(!response.ok){
      repelisCache.set(key,{available:false,expires:Date.now()+60*1000});
      return false;
    }
    const html=(await response.text()).slice(0,1_500_000);
    const text=html.replace(/<script[\s\S]*?<\/script>/gi," ")
      .replace(/<style[\s\S]*?<\/style>/gi," ")
      .replace(/<[^>]*>/g," ")
      .replace(/&amp;/gi,"&").replace(/&#x27;|&#39;/gi,"'")
      .replace(/&quot;/gi,'"').replace(/\s+/g," ");
    const languageBlock=(text.match(/Idiomas\s*:\s*([^<]{0,80})/i)||[])[1]||"";
    const compactLanguages=languageBlock.toUpperCase().replace(/[^A-Z]/g,"");
    const available=compactLanguages.startsWith("LAT")||compactLanguages.startsWith("CAS");
    repelisCache.set(key,{available,expires:Date.now()+(available?REPELIS_TTL:60*1000)});
    return available;
  }catch{
    repelisCache.set(key,{available:false,expires:Date.now()+60*1000});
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
    // TMDB details when RepelisHD cannot verify the Spanish-dub exception.
    const needsEarlyRepelis=spanishAllowed&&(!nativeAllowedFromItem||(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry));
    const earlyRepelis=needsEarlyRepelis?await hasRepelisSpanishDub(media,item):false;
    if(!nativeAllowedFromItem&&!earlyRepelis) return {id:String(item.id),eligible:false};
    if(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry&&!earlyRepelis) return {id:String(item.id),eligible:false};
    const details=await tmdbDetails(media,item.id,env);
    const origin=normalizeLanguage(details.original_language||item.original_language);
    const countries=[...itemCountries,...(details.production_countries||[]).map(c=>String(c.iso_3166_1||"").toUpperCase())];
    const countryBlocked=countries.some(c=>(countryExclude||[]).map(x=>String(x).toUpperCase()).includes(c));
    const nativeAllowed=!!ignoreLanguage||(included.includes(origin)&&!excluded.includes(origin));
    const repelis=earlyRepelis;
    const originInPreferredCountry=countries.some(c=>preferredCountries.includes(c));
    const countryAllowed=!preferredCountries.length||originInPreferredCountry||repelis;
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
    const eligible=isOfficial&&!anime&&!countryBlocked&&countryAllowed&&(nativeAllowed||repelis)&&ageAllowed&&runtimeAllowed;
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
    if(request.method==="GET"&&url.pathname==="/debug-title"){
      const media=url.searchParams.get("media")==="movie"?"movie":"tv";
      const id=String(url.searchParams.get("id")||"");
      if(!id||[...id].some(ch=>ch<"0"||ch>"9")) return Response.json({error:"Invalid ID"},{status:400});
      try{
        const details=await tmdbDetails(media,id,env);
        const item={...details,genre_ids:(details.genres||[]).map(g=>g.id)};
        const repelis=await hasRepelisSpanishDub(media,item);
        const evaluation=await evaluate(item,media,env,[],[],["es"],[],"US",13,20,false);
        const route=media==="tv"?"ver-serie":"ver-pelicula";
        const direct=await fetch("https://www1.repelishd.ws/"+route+"/"+id,{
          headers:{accept:"text/html,application/xhtml+xml","user-agent":"Mozilla/5.0 (compatible; EclipseCatalog/1.0)"},
          signal:AbortSignal.timeout(8000),redirect:"follow"
        });
        const raw=(await direct.text()).slice(0,100000);
        const plain=raw.replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ").replace(/<[^>]*>/g," ").replace(/\s+/g," ");
        const languageBlock=(plain.match(/Idiomas\s*:\s*([^<]{0,80})/i)||[])[1]||"";
        let indexSize=null,indexHas=null;
        if(media==="tv"){
          try{const index=await loadRepelisTvIndex();indexSize=index.size;indexHas=index.has(id);}catch{}
        }
        return Response.json({id,repelis,evaluation,directStatus:direct.status,directUrl:direct.url,
          contentType:direct.headers.get("content-type"),htmlLength:raw.length,languageBlock,
          htmlStart:raw.slice(0,500),indexSize,indexHas,official:official(details),anime:isAnime(item,details,media),
          original_language:details.original_language,genres:details.genres,production_companies:details.production_companies,
          runtime:details.runtime,episode_run_time:details.episode_run_time,release_date:details.release_date});
      }catch(error){return Response.json({error:String(error)},{status:502});}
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
        const response=await fetch(discoverUrl,{headers:{accept:"application/json"},signal:AbortSignal.timeout(4500)});
        if(!response.ok)return Response.json({error:"TMDB discover HTTP "+response.status},{status:502});
        const data=await response.json();
        const items=Array.isArray(data.results)?data.results:[];
        if(items.length>20)return Response.json({error:"TMDB page exceeded the 20-title shard limit."},{status:502});
        const results=[];
      // Bound detail/RepelisHD fan-out per shard. Twelve page shards can run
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
