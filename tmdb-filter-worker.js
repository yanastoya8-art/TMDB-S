const CACHE_TTL=6*60*60*1000;
const cache=new Map();
const serieslyCache=new Map();
const justwatchCache=new Map();
const justwatchDiagnostics=new Map();
const SERIESLY_TTL=6*60*60*1000;
function normalizeLanguage(v){return String(v||"").trim().toLowerCase().replace("_","-").split("-")[0];}
function normalizeTitle(v){return String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();}
async function tmdbDetails(media,id,env){
  const key=media+":"+id, cached=cache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.value;
  const url=new URL("https://api.themoviedb.org/3/"+media+"/"+id);
  url.searchParams.set("api_key",env.TMDB_API_KEY);
  url.searchParams.set("append_to_response",media==="tv"?"keywords,content_ratings":"keywords,release_dates");
  const response=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(2500),cf:{cacheEverything:true,cacheTtl:86400}});
  if(!response.ok) throw new Error("TMDB detail HTTP "+response.status);
  const value=await response.json();
  cache.set(key,{value,expires:Date.now()+CACHE_TTL});
  return value;
}
async function hasSeriesly(media,item){
  const key=media+":"+item.id,cached=serieslyCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.available;
  const route=media==="tv"?"serie":"pelicula";
  try{
    const response=await fetch("https://seriesly.online/"+route+"/"+encodeURIComponent(String(item.id)),{
      headers:{accept:"text/html","user-agent":"Mozilla/5.0 (compatible; EclipseCatalog/1.0)"},
      signal:AbortSignal.timeout(4500),redirect:"follow"
    });
    if(!response.ok) return false;
    const html=(await response.text()).slice(0,1_500_000);
    const text=html.replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ")
      .replace(/<[^>]*>/g," ").replace(/&amp;/gi,"&").replace(/&#x27;|&#39;/gi,"'")
      .replace(/&quot;/gi,'"').replace(/\s+/g," ").toLowerCase();
    const pageTitle=normalizeTitle(text);
    // Seriesly may display the localized or original title. Test every
    // TMDB title variant instead of only the first non-empty field.
    const titleCandidates=[item.name,item.original_name,item.title,item.original_title]
      .map(normalizeTitle).filter(title=>title.length>=4);
    const available=titleCandidates.some(title=>pageTitle.includes(title));
    serieslyCache.set(key,{available,expires:Date.now()+SERIESLY_TTL});
    return available;
  }catch{
    serieslyCache.set(key,{available:false,expires:Date.now()+5*60*1000});
    return false;
  }
}
const JUSTWATCH_SEARCH_QUERY=`query GetSearchTitles(
  $searchTitlesFilter: TitleFilter!,
  $country: Country!,
  $language: Language!,
  $first: Int!,
  $filter: OfferFilter!,
  $offset: Int = 0
) {
  popularTitles(country:$country,filter:$searchTitlesFilter,first:$first,sortBy:POPULAR,sortRandomSeed:0,offset:$offset) {
    edges {
      node {
        id
        objectId
        objectType
        content(country:$country,language:$language) {
          title
          originalReleaseYear
          externalIds { tmdbId }
        }
        offers(country:$country,platform:WEB,filter:$filter) { audioLanguages }
      }
    }
  }
}`;
async function hasJustWatchAudio(media,item,languageInclude,languageExclude){
  const excluded=(languageExclude||[]).map(normalizeLanguage);
  const allowed=(languageInclude||[]).map(normalizeLanguage).filter(code=>["en","es"].includes(code)&&!excluded.includes(code));
  if(!allowed.length) return false;
  const key=media+":"+item.id+":"+allowed.sort().join(",");
  const cached=justwatchCache.get(key);
  if(cached&&cached.expires>Date.now()) return cached.available;
  const title=item.name||item.title||"";
  if(!title) return false;
  try{
    const response=await fetch("https://apis.justwatch.com/graphql",{
      method:"POST",
      headers:{"content-type":"application/json","accept":"application/json"},
      body:JSON.stringify({
        operationName:"GetSearchTitles",
        variables:{
          first:8,
          searchTitlesFilter:{
            searchQuery:title,
            packages:null,
            includeTitlesWithoutUrl:true,
            objectTypes:[media==="tv"?"SHOW":"MOVIE"],
            releaseYear:{min:null,max:null}
          },
          country:"GB",
          language:"en",
          filter:{bestOnly:true},
          offset:null
        },
        query:JUSTWATCH_SEARCH_QUERY
      }),
      signal:AbortSignal.timeout(5000)
    });
    const data=await response.json();
    if(!response.ok||data.errors) {
      justwatchDiagnostics.set(String(item.id),{status:response.status,errors:data.errors||null});
      justwatchCache.set(key,{available:false,expires:Date.now()+5*60*1000});
      return false;
    }
    const edges=data.data?.popularTitles?.edges||[];
    const titleNorm=normalizeTitle(title);
    const matching=edges.map(edge=>edge.node).filter(node=>{
      const content=node.content||{};
      const tmdbId=content.externalIds?.tmdbId;
      return String(tmdbId)===String(item.id)||
        (normalizeTitle(content.title||"")===titleNorm&&
         (!content.originalReleaseYear||!item.first_air_date||
          Math.abs(Number(String(item.first_air_date).slice(0,4))-Number(content.originalReleaseYear))<=1));
    });
    const languages=matching.flatMap(node=>(node.offers||[]).flatMap(offer=>offer.audioLanguages||[]))
      .map(code=>String(code).toLowerCase());
    const available=languages.some(code=>
      (allowed.includes("en")&&code.startsWith("en"))||
      (allowed.includes("es")&&code.startsWith("es"))
    );
    justwatchDiagnostics.set(String(item.id),{status:response.status,matched:matching.length,languages,available});
    justwatchCache.set(key,{available,expires:Date.now()+(available?6:1)*60*60*1000});
    return available;
  }catch(error){
    justwatchDiagnostics.set(String(item.id),{error:String(error)});
    justwatchCache.set(key,{available:false,expires:Date.now()+5*60*1000});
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
async function evaluate(item,media,env,countryExclude,countryInclude,languageInclude,languageExclude,certCountry,minAgeRating,minRuntime,ignoreLanguage,debugId){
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
    // TMDB details when Seriesly cannot verify the Spanish-dub exception.
    const needsEarlySeriesly=spanishAllowed&&(!nativeAllowedFromItem||(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry));
    const earlySeriesly=needsEarlySeriesly?await hasSeriesly(media,item):false;
    const needsJustWatch=!ignoreLanguage&&included.some(code=>["en","es"].includes(code)&&!excluded.includes(code))&&
      (!nativeAllowedFromItem||(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry));
    const justwatch=needsJustWatch&&!earlySeriesly?await hasJustWatchAudio(media,item,included,excluded):false;
    if(!nativeAllowedFromItem&&!earlySeriesly&&!justwatch) return {id:String(item.id),eligible:false,...(String(item.id)===String(debugId)?{debug:{id:item.id,itemOrigin,itemCountries,nativeAllowedFromItem,earlySeriesly,justwatch,justwatchDetails:justwatchDiagnostics.get(String(item.id))}}:{})};
    if(media==="tv"&&preferredCountries.length>0&&!itemInPreferredCountry&&!earlySeriesly&&!justwatch) return {id:String(item.id),eligible:false,...(String(item.id)===String(debugId)?{debug:{id:item.id,itemOrigin,itemCountries,nativeAllowedFromItem,earlySeriesly,justwatch,justwatchDetails:justwatchDiagnostics.get(String(item.id))}}:{})};
    const details=await tmdbDetails(media,item.id,env);
    const origin=normalizeLanguage(details.original_language||item.original_language);
    const countries=[...itemCountries,...(details.production_countries||[]).map(c=>String(c.iso_3166_1||"").toUpperCase())];
    const countryBlocked=countries.some(c=>(countryExclude||[]).map(x=>String(x).toUpperCase()).includes(c));
    const nativeAllowed=!!ignoreLanguage||(included.includes(origin)&&!excluded.includes(origin));
    const seriesly=earlySeriesly;
    const originInPreferredCountry=countries.some(c=>preferredCountries.includes(c));
    const countryAllowed=!preferredCountries.length||originInPreferredCountry||seriesly||justwatch;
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
    const eligible=isOfficial&&!anime&&!countryBlocked&&countryAllowed&&(nativeAllowed||seriesly||justwatch)&&ageAllowed&&runtimeAllowed;
    const debug=String(item.id)===String(debugId)?{id:item.id,name:item.name||item.title,origin,countries,
      isOfficial,anime,countryBlocked,countryAllowed,nativeAllowed,seriesly,justwatch,eligible,selectedRating,ageAllowed,runtimeValues,runtimeAllowed,
      genres:item.genre_ids||[],productionCompanies:(details.production_companies||[]).map(c=>c.name),
      ratings:ratingEntries,keywords:(media==="tv"?(details.keywords?.results||[]):(details.keywords?.keywords||[])).map(k=>k.name)}:undefined;
    return {id:String(item.id),eligible,...(debug?{debug}:{})};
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
      // Bound detail/Seriesly fan-out per shard. Twelve page shards can run
      // together without flooding TMDB with hundreds of simultaneous requests.
      for(let offset=0;offset<items.length;offset+=5){
        const batch=await Promise.all(items.slice(offset,offset+5).map(item=>
          obviouslyAnime(item,media)?{id:String(item.id),eligible:false}:
          evaluate(item,media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.minRuntime,body.ignoreLanguage,body.debugId)
        ));
        results.push(...batch);
      }
        const eligibleIds=new Set(results.filter(v=>v.eligible).map(v=>String(v.id)));
        return Response.json({page,total_pages:data.total_pages,total_results:data.total_results,
          results:items.filter(item=>eligibleIds.has(String(item.id))),debug:results.filter(v=>v.debug).map(v=>v.debug)},
          {headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
      }catch(error){
        return Response.json({error:error instanceof Error?error.message:"Scan shard failed"},{status:502});
      }
    }
    if(url.pathname!=="/batch") return Response.json({error:"Not found"},{status:404});
    if(!Array.isArray(body.items)||body.items.length>20)return Response.json({error:"Batch must contain 1-20 titles."},{status:400});
    const results=await Promise.all(body.items.map(item=>evaluate(item,media,env,body.countryExclude,body.countryInclude,body.languageInclude,body.languageExclude,body.certCountry,body.minAgeRating,body.minRuntime,body.ignoreLanguage,body.debugId)));
    return Response.json({results},{headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
  }
};
