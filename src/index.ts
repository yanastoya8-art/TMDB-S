export interface Env { TMDB_API_KEY: string; ASSETS: Fetcher }

const CORS: Record<string,string> = {
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Methods":"GET,HEAD,OPTIONS",
  "Access-Control-Allow-Headers":"*",
  "Cache-Control":"no-store"
};
const cache = new Map<string,{expires:number; body:string; status:number}>();
const TTL = 5 * 60_000;
const serieslyCache = new Map<string,{expires:number; available:boolean}>();
const SERIESLY_TTL = 6 * 60 * 60_000;

async function hasSerieslySpanishDub(media:"movie"|"tv", item:any):Promise<boolean> {
  const id=item.id;
  const key=media+":"+String(id);
  const cached=serieslyCache.get(key);
  if(cached && cached.expires>Date.now()) return cached.available;
  try {
    const title=String(item.name||item.title||item.original_name||item.original_title||"").trim();
    if(!title) return false;
    const route=media==="tv"?"serie":"pelicula";
    const slug=title.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");
    const urls=[
      "https://seriesly.online/"+route+"/"+encodeURIComponent(String(id))
    ];
    const normalizedTitle=title.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
    let available=false;
    for(const url of urls) {
      try {
        const response=await fetch(url,{
          headers:{Accept:"text/html","User-Agent":"Mozilla/5.0 (compatible; EclipseCatalog/1.0)"},
          signal:AbortSignal.timeout(5000),
          redirect:"follow"
        });
        if(!response.ok) continue;
        const html=(await response.text()).slice(0,1_500_000);
        const text=html.replace(/<script[\s\S]*?<\/script>/gi," ")
          .replace(/<style[\s\S]*?<\/style>/gi," ")
          .replace(/<[^>]*>/g," ").replace(/&amp;/gi,"&").replace(/&#x27;|&#39;/gi,"'")
          .replace(/&quot;/gi,'"').replace(/\s+/g," ").toLowerCase();
        const normalizedPage=text.normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g," ");
        if(normalizedPage.includes(normalizedTitle)) { available=true; break; }
      } catch { /* try the next Seriesly lookup form */ }
    }
    serieslyCache.set(key,{available,expires:Date.now()+SERIESLY_TTL});
    return available;
  } catch {
    // Fail closed: if Seriesly cannot be checked, do not treat an unverified
    // non-English/non-Spanish original-language title as dubbed.
    serieslyCache.set(key,{available:false,expires:Date.now()+5*60_000});
    return false;
  }
}

async function filterSerieslyDubbed(items:any[],media:"movie"|"tv"):Promise<any[]> {
  const out:any[]=[];
  const concurrency=8;
  for(let i=0;i<items.length;i+=concurrency) {
    const batch=items.slice(i,i+concurrency);
    const checks=await Promise.all(batch.map(item=>hasSerieslySpanishDub(media,item)));
    batch.forEach((item,index)=>{if(checks[index]) out.push(item);});
  }
  return out;
}
const MOVIE_GENRES: Record<string,string> = {
  "sci-fi":"878", "sci fi":"878", scifi:"878", "science-fiction":"878",
  action:"28", adventure:"12", animation:"16", comedy:"35", crime:"80",
  documentary:"99", drama:"18", family:"10751", fantasy:"14", history:"36",
  horror:"27", music:"10402", musical:"10402", mystery:"9648", romance:"10749",
  "science fiction":"878", "tv movie":"10770", thriller:"53", war:"10752", western:"37"
};
const TV_GENRES: Record<string,string> = {
  fantasy:"10765", "sci-fi":"10765", "sci fi":"10765", scifi:"10765",
  "science fiction":"10765", "science-fiction":"10765",
  "action & adventure":"10759", action:"10759", adventure:"10759",
  animation:"16", comedy:"35", crime:"80", documentary:"99", drama:"18",
  family:"10751", kids:"10762", mystery:"9648", news:"10763", reality:"10764",
  "sci-fi & fantasy":"10765", "science fiction & fantasy":"10765",
  soap:"10766", talk:"10767", "war & politics":"10768", western:"37"
};
function genreIds(values:string[],media:"movie"|"tv"):string[] {
  const map=media==="movie"?MOVIE_GENRES:TV_GENRES;
  const ids:string[]=[];
  for(const raw of values) {
    const name=raw.toLowerCase().replace(/[_-]/g," ").replace(/\s+/g," ").trim();
    const id=map[name];
    if(!id) throw new Error("Unknown "+media+" genre: "+raw+". Use genre names, not TMDB IDs.");
    ids.push(id);
  }
  return uniq(ids);
}
const productionCache = new Map<string,{expires:number; trusted:boolean}>();
const PRODUCTION_TTL = 6 * 60 * 60_000;
async function hasKnownOfficialProduction(media:"movie"|"tv",id:number|string,key:string):Promise<boolean> {
  const cacheKey=media+":"+String(id);
  const cached=productionCache.get(cacheKey);
  if(cached && cached.expires>Date.now()) return cached.trusted;
  try {
    const details=await tmdb("/"+media+"/"+id,new URLSearchParams(),key);
    const companies=Array.isArray(details.production_companies)?details.production_companies:[];
    const valid=companies.some((company:any)=>{
      const name=String(company?.name||"").trim().toLowerCase();
      const companyId=Number(company?.id);
      if(!name || !Number.isSafeInteger(companyId) || companyId<=0) return false;
      return !/(unknown|unofficial|fan[ -]?made|fan[ -]?film|non[ -]?official)/i.test(name);
    });
    productionCache.set(cacheKey,{trusted:valid,expires:Date.now()+PRODUCTION_TTL});
    return valid;
  } catch {
    productionCache.set(cacheKey,{trusted:false,expires:Date.now()+5*60_000});
    return false;
  }
}
async function filterKnownOfficialProductions(items:any[],media:"movie"|"tv",key:string):Promise<any[]> {
  const out:any[]=[];
  const concurrency=8;
  for(let i=0;i<items.length;i+=concurrency) {
    const batch=items.slice(i,i+concurrency);
    const checks=await Promise.all(batch.map(item=>hasKnownOfficialProduction(media,item.id,key)));
    batch.forEach((item,index)=>{if(checks[index]) out.push(item);});
  }
  return out;
}
const json = (data:unknown,status=200) => new Response(JSON.stringify(data),{status,headers:{...CORS,"Content-Type":"application/json"}});
const csv = (v:string|null) => (v||"").split(/[|,]/).map(x=>x.trim()).filter(Boolean);
const bool = (v:string|null) => v === "1" || v === "true";
const num = (v:string|null) => v == null || v === "" ? undefined : Number(v);
const uniq = (xs:string[]) => [...new Set(xs)];
function appendList(params:URLSearchParams,key:string,values:string[],separator="|") {
  if(values.length) params.set(key,uniq(values).join(separator));
}
function normalizeLanguage(v:string) {
  return v.trim().toLowerCase().replace("_","-").split("-")[0];
}
function certRank(media:string, cert:string):number {
  const value=cert.trim().toUpperCase().replace(/\s/g,"");
  const movie=["G","TV-Y","TV-G","PG","TV-PG","PG-13","TV-14","R","TV-MA","NC-17"];
  const tv=["TV-Y","TV-G","TV-PG","TV-14","TV-MA"];
  const list=media==="tv"?tv:movie;
  const i=list.indexOf(value);
  return i<0?-1:i;
}
async function tmdb(path:string, params:URLSearchParams, key:string):Promise<any> {
  const p=new URLSearchParams(params); p.set("api_key",key);
  const url="https://api.themoviedb.org/3"+path+"?"+p.toString();
  let lastError:Error|undefined;
  for(let attempt=0;attempt<4;attempt++) {
    try {
      const r=await fetch(url,{headers:{Accept:"application/json"}});
      const body=await r.text();
      if(r.ok) return JSON.parse(body);
      const error=new Error("TMDB "+r.status+": "+body.slice(0,300));
      lastError=error;
      if(r.status!==429 && r.status<500) throw error;
      const retryAfter=Number(r.headers.get("Retry-After")||0);
      const delay=retryAfter>0?Math.min(10_000,retryAfter*1000):Math.min(8_000,1000*Math.pow(2,attempt));
      if(attempt<3) await new Promise(resolve=>setTimeout(resolve,delay));
    } catch(error) {
      if(error instanceof Error && error.message.startsWith("TMDB ") && !/TMDB (429|5\\d\\d):/.test(error.message)) throw error;
      lastError=error instanceof Error?error:new Error(String(error));
      if(attempt<3) await new Promise(resolve=>setTimeout(resolve,Math.min(8_000,1000*Math.pow(2,attempt))));
    }
  }
  throw lastError||new Error("TMDB request failed after retries");
}

async function browse(requestUrl:URL, media:"movie"|"tv", key:string, ctx?:ExecutionContext):Promise<Response> {
  const q=requestUrl.searchParams;
  const page=Math.max(1,Math.min(500,Number(q.get("page")||1)));
  const upcoming=bool(q.get("upcoming"));
  const dateSortField=media==="movie"?"primary_release_date":"first_air_date";
  const requestedSort=(q.get("sort_by")||q.get("sort")||"popularity.desc").trim().toLowerCase();
  const sortAliases:Record<string,string>={
    newest:dateSortField+".desc", "newest first":dateSortField+".desc",
    oldest:dateSortField+".asc", "oldest first":dateSortField+".asc",
    "release_date.desc":dateSortField+".desc", "release_date.asc":dateSortField+".asc",
    "date.desc":dateSortField+".desc", "date.asc":dateSortField+".asc"
  };
  let normalizedSort=sortAliases[requestedSort]||requestedSort;
  if(media==="tv") normalizedSort=normalizedSort.replace(/^primary_release_date\./, "first_air_date.");
  else normalizedSort=normalizedSort.replace(/^first_air_date\./, "primary_release_date.");
  const p=new URLSearchParams({include_adult:"false",include_video:"false",page:String(page),sort_by:normalizedSort});
  const yearFrom=num(q.get("yearFrom")) ?? 1994;
  const yearTo=num(q.get("yearTo"));
  if(yearFrom!==undefined) p.set(media==="movie"?"primary_release_date.gte":"first_air_date.gte",String(yearFrom)+"-01-01");
  if(yearTo!==undefined) p.set(media==="movie"?"primary_release_date.lte":"first_air_date.lte",String(yearTo)+"-12-31");
  const minRating=upcoming?undefined:num(q.get("minRating")) ?? 6;
  if(minRating!==undefined) p.set("vote_average.gte",String(minRating));
  const minVotes=num(q.get("minVotes")); if(minVotes!==undefined) p.set("vote_count.gte",String(minVotes));
  const minRuntime=num(q.get("minRuntime")) ?? 20;
  p.set("with_runtime.gte",String(minRuntime));
  let genreInclude:string[], genreExclude:string[];
  try {
    genreInclude=genreIds(csv(q.get("genreInclude")),media);
    genreExclude=genreIds(csv(q.get("genreExclude")),media);
  } catch(error) {
    return json({error:error instanceof Error?error.message:"Invalid genre filter"},400);
  }
  appendList(p,"with_genres",genreInclude,"|"); // OR: any selected include genre
  appendList(p,"without_genres",genreExclude,"|");
  const languageInclude=upcoming?[]:csv(q.get("languageInclude") ?? "en,es").map(normalizeLanguage);
  const languageExclude=upcoming?[]:csv(q.get("languageExclude")).map(normalizeLanguage);
  // TMDB discover accepts one original_language; multi-select and exclusion are
  // applied to the returned page below so language remains independent of country.
  const countryInclude=csv(q.get("countryInclude")).map(x=>x.toUpperCase());
  const countryExclude=csv(q.get("countryExclude")).map(x=>x.toUpperCase());
  appendList(p,"with_origin_country",countryInclude,"|");
  // Production-company eligibility is verified from each title's TMDB details below.
  // The client no longer needs to provide company IDs or maintain an allowlist.
  // Eclipse defaults: exclude documentary, news, reality, talk and musical
  // categories unless the caller explicitly supplies a different list.
  const excluded=csv(q.get("excludeCategories") ?? "documentary,news,reality,talk,musical");
  const genreMap=media==="movie"?MOVIE_GENRES:TV_GENRES;
  // Default category exclusions that do not exist for a media type are ignored.
  const excludedIds=uniq([...excluded.map(name=>genreMap[name.toLowerCase().replace(/[_-]/g," ").trim()]).filter(Boolean),...genreExclude]);
  appendList(p,"without_genres",excludedIds,"|");
  const certCountry=q.get("certificationCountry")||"US";
  const minAge=q.get("minAgeRating") || "13";
  if(minAge) {
    p.set("certification_country",certCountry);
    // Minimum age must use certification.gte (not .lte); .lte would admit
    // younger classifications and invert the intended safety filter.
    p.set("certification.gte",q.get("certificationGte") || (media==="tv"?"TV-14":"PG-13"));
  }
  const dateField=media==="movie"?"primary_release_date":"first_air_date";
  if(upcoming) {
    const today=new Date().toISOString().slice(0,10);
    p.delete("vote_average.gte");
    p.set(dateField+".gte",today);
    p.set("sort_by",q.get("sort_by")||dateField+".asc");
  }
  const path="/discover/"+media;
  const logicalPage=page;
  const cacheQuery=new URLSearchParams(q);
  cacheQuery.delete("_prefetch");
  const cacheKey=path+"?"+p.toString()+"&local="+cacheQuery.toString();
  const cached=cache.get(cacheKey);
  if(cached && cached.expires>Date.now()) return new Response(cached.body,{status:cached.status,headers:{...CORS,"Content-Type":"application/json","X-Cache":"HIT"}});
  // A logical Eclipse page contains 30 eligible titles, not 30 raw TMDB
  // candidates. Re-scan from TMDB page 1 so page boundaries remain stable,
  // and continue across TMDB pages until this logical page is full.
  const targetCount=logicalPage*30;
  let nextTmdbPage=1;
  let totalTmdbPages=1;
  let firstData:any=null;
  const eligible:any[]=[];
  async function filterCandidates(candidates:any[]):Promise<any[]> {
    let filtered=candidates.filter((item:any)=>{
      const ids=(item.genre_ids||[]).map(String);
      if(excludedIds.some(id=>ids.includes(id))) return false;
      const originalLanguage=normalizeLanguage(item.original_language||"");
      const isAnime=ids.includes("16") && (originalLanguage==="ja"
        || (item.origin_country||[]).some((country:string)=>String(country).toUpperCase()==="JP"));
      if(isAnime) return false;
      const isEnglishOrSpanish=originalLanguage==="en" || originalLanguage==="es";
      if(isEnglishOrSpanish && languageInclude.length && !languageInclude.includes(originalLanguage)) return false;
      if(languageExclude.includes(originalLanguage)) return false;
      if(countryExclude.length && media==="tv" && (item.origin_country||[]).some((country:string)=>countryExclude.includes(country.toUpperCase()))) return false;
      if(countryInclude.length && !(item.origin_country||[]).some((country:string)=>countryInclude.includes(country.toUpperCase()))) return false;
      const minY=num(q.get("yearFrom")) ?? 1994;
      const date=String(item[media==="movie"?"release_date":"first_air_date"]||"");
      if(date && Number(date.slice(0,4))<minY) return false;
      const maxY=num(q.get("yearTo")); if(maxY!==undefined && date && Number(date.slice(0,4))>maxY) return false;
      if(!upcoming && minRating!==undefined && Number(item.vote_average||0)<minRating) return false;
      return true;
    });
    // One TMDB details request per candidate combines production provenance,
    // anime classification and movie production-country checks. This avoids
    // issuing separate detail calls for each filter and stays below the
    // Cloudflare Workers subrequest ceiling for a single 20-result TMDB page.
    const detailChecks:any[]=[];
    for(let i=0;i<filtered.length;i+=8) {
      const batch=filtered.slice(i,i+8);
      const checks=await Promise.all(batch.map(async(item:any)=>{
        try {
          const details=await tmdb("/"+media+"/"+item.id,new URLSearchParams({append_to_response:"keywords"}),key);
          const companies=Array.isArray(details.production_companies)?details.production_companies:[];
          const official=companies.some((company:any)=>{
            const name=String(company?.name||"").trim().toLowerCase();
            const companyId=Number(company?.id);
            return !!name && Number.isSafeInteger(companyId) && companyId>0
              && !/(unknown|unofficial|fan[ -]?made|fan[ -]?film|non[ -]?official)/i.test(name);
          });
          const keywordData=media==="movie"?(details.keywords?.keywords||[]):(details.keywords?.results||[]);
          const keywords=keywordData.map((keyword:any)=>String(keyword.name||"").toLowerCase());
          const countries=(details.production_countries||[]).map((country:any)=>String(country.iso_3166_1||"").toUpperCase());
          const origin=normalizeLanguage(details.original_language||item.original_language||"");
          const anime=(item.genre_ids||[]).map(String).includes("16")
            && (origin==="ja" || countries.includes("JP")
              || keywords.some((name:string)=>/\\banime\\b|japanese animation|anime series|anime film/.test(name)));
          const countryBlocked=media==="movie" && countries.some((country:string)=>countryExclude.includes(country));
          return {id:String(item.id),official,anime,countryBlocked};
        } catch { return {id:String(item.id),official:false,anime:false,countryBlocked:true}; }
      }));
      detailChecks.push(...checks);
    }
    const detailById=new Map(detailChecks.map((entry:any)=>[entry.id,entry]));
    filtered=filtered.filter((item:any)=>{
      const detail=detailById.get(String(item.id));
      return !!detail?.official && !detail.anime && !detail.countryBlocked;
    });
    const needsSeriesly=filtered.filter((item:any)=>{
      const language=normalizeLanguage(item.original_language||"");
      return language!=="en" && language!=="es";
    });
    const serieslyEligible=await filterSerieslyDubbed(needsSeriesly,media);
    const serieslyIds=new Set(serieslyEligible.map((item:any)=>String(item.id)));
    return filtered.filter((item:any)=>{
      const language=normalizeLanguage(item.original_language||"");
      return language==="en" || language==="es" || serieslyIds.has(String(item.id));
    });
  }
  // Scan TMDB pages until enough titles survive every Eclipse filter.
  // A 5-second Seriesly request timeout and parallel metadata checks prevent
  // slow individual lookups from serially blocking the entire page.
  while(nextTmdbPage<=totalTmdbPages && eligible.length<targetCount) {
    const pageParams=new URLSearchParams(p);
    pageParams.set("page",String(nextTmdbPage));
    const pageData=await tmdb(path,pageParams,key);
    if(!firstData) {
      firstData=pageData||{results:[],total_pages:1,total_results:0};
      totalTmdbPages=Math.max(1,Number(firstData.total_pages||1));
    }
    const candidates=Array.isArray(pageData?.results)?pageData.results:[];
    if(!candidates.length) break;
    eligible.push(...await filterCandidates(candidates));
    nextTmdbPage++;
  }
  const firstPage=firstData||{results:[],total_pages:1,total_results:0};
  const logicalTotalPages=Math.max(1,Math.ceil(Number(firstPage.total_results||0)/30));
  const data={...firstPage,results:eligible.slice((logicalPage-1)*30,logicalPage*30),
    total_pages:logicalTotalPages,
    total_results:Number(firstPage.total_results||0)};
  let results=data.results;
  // Apply release-date ordering after all local eligibility filters as well,
  // so rejected records cannot leave the visible page out of chronological order.
  if(normalizedSort===dateSortField+".desc" || normalizedSort===dateSortField+".asc") {
    const direction=normalizedSort.endsWith(".desc")?-1:1;
    results.sort((a:any,b:any)=>{
      const ad=String(a[media==="movie"?"release_date":"first_air_date"]||"");
      const bd=String(b[media==="movie"?"release_date":"first_air_date"]||"");
      return ad===bd?0:(ad<bd?-1:1)*direction;
    });
  }
  results=results.slice(0,30);
  const result={...data,results,page:logicalPage,per_page:30,tmdbPagesScanned:nextTmdbPage-1,filters:{media,upcoming,genreMode:"OR",languageIndependentOfCountry:true,knownOfficialProductionRequired:true,serieslySpanishDubGate:true,animeSeparatedFromAnimation:true,sortBy:normalizedSort}};
  const body=JSON.stringify(result);
  cache.set(cacheKey,{body,status:200,expires:Date.now()+TTL});
  // Warm the next logical page in the background. The _prefetch flag prevents
  // recursive warming; its value is excluded from the cache key so the normal
  // client request can reuse the warmed result.
  if(page<500 && q.get("_prefetch")!=="1" && ctx) {
    const nextUrl=new URL(requestUrl.toString());
    nextUrl.searchParams.set("page",String(page+1));
    nextUrl.searchParams.set("_prefetch","1");
    ctx.waitUntil((async()=>{
      try { await browse(nextUrl,media,key); } catch { /* prefetch is best effort */ }
    })());
  }
  return new Response(body,{status:200,headers:{...CORS,"Content-Type":"application/json","X-Cache":"MISS"}});
}
export default {
  async fetch(request:Request,env:Env,ctx:ExecutionContext):Promise<Response> {
    if(request.method==="OPTIONS") return new Response(null,{headers:CORS});
    if(request.method!=="GET" && request.method!=="HEAD") return json({error:"Method not allowed"},405);
    const url=new URL(request.url);
    try {
      if(url.pathname==="/" || url.pathname==="/index.html" || url.pathname==="/tester") {
        const assetUrl=new URL(request.url);
        assetUrl.pathname="/index.html";
        return env.ASSETS.fetch(new Request(assetUrl,request));
      }
      if(url.pathname==="/health") return json({ok:true,service:"tmdb-proxy",filterApi:true});
      if(!env.TMDB_API_KEY) return json({error:"TMDB_API_KEY secret is not configured"},500);
      if(url.pathname==="/api/eclipse/movies") return await browse(url,"movie",env.TMDB_API_KEY,ctx);
      if(url.pathname==="/api/eclipse/tv") return await browse(url,"tv",env.TMDB_API_KEY,ctx);
      let apiPath=url.pathname;
      const prefix=apiPath.match(/^\/tmdb(\/.*)?$/);
      if(prefix) apiPath=prefix[1]||"/";
      if(apiPath.startsWith("/image/")) {
        const image=await fetch("https://image.tmdb.org"+apiPath.slice(6)+url.search);
        return new Response(image.body,{status:image.status,headers:{...CORS,"Content-Type":image.headers.get("content-type")||"image/jpeg","Cache-Control":"public, max-age=86400"}});
      }
      const params=new URLSearchParams(url.searchParams);
      params.delete("debug");
      const key=params.get("api_key")||env.TMDB_API_KEY;
      params.delete("api_key");
      const debug=url.searchParams.get("debug")==="1";
      if(debug) return json({debug_tmdb_url:"https://api.themoviedb.org/3"+apiPath+"?"+params.toString()+"&api_key=***",api_path:apiPath});
      const cacheKey=apiPath+"?"+params.toString();
      const cached=cache.get(cacheKey);
      if(cached && cached.expires>Date.now()) return new Response(cached.body,{status:cached.status,headers:{...CORS,"Content-Type":"application/json","X-Cache":"HIT"}});
      const data=await tmdb(apiPath,params,key);
      const body=JSON.stringify(data);
      cache.set(cacheKey,{body,status:200,expires:Date.now()+TTL});
      return new Response(body,{headers:{...CORS,"Content-Type":"application/json","X-Cache":"MISS"}});
    } catch(error) {
      return json({error:error instanceof Error?error.message:"Unexpected proxy error"},502);
    }
  }
};
