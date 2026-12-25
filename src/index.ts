export interface Env { TMDB_API_KEY: string; ASSETS: Fetcher; TMDB_FILTER_SERVICE: Fetcher; SCAN_STATE?: KVNamespace; SCAN_STATE_DO?: any }

// A Durable Object provides strongly consistent cursor storage across Worker POPs.
export class ScanState {
  constructor(private state: DurableObjectState) {}
  async fetch(request: Request): Promise<Response> {
    if (request.method === "PUT") {
      const incoming = (await request.json() as any)?.seed;
      if (!incoming || typeof incoming !== "object") return Response.json({error:"Invalid scan seed"},{status:400});
      const current = await this.state.storage.get<any>("seed");
      const progress = (value:any) => Math.max(0,Number(value?.shardsScanned||0)) +
        (Array.isArray(value?.cursors) ? value.cursors.reduce((sum:number,c:any)=>sum+Math.max(0,Number(c?.page||0)-1),0) : 0);
      if (!current || progress(incoming) >= progress(current)) await this.state.storage.put("seed",incoming);
      return Response.json({ok:true});
    }
    if (request.method === "GET") return Response.json({seed:(await this.state.storage.get<any>("seed")) ?? null});
    return new Response("Method not allowed",{status:405});
  }
}

async function durableScanSeed(env:Env|undefined,key:string,seed?:any):Promise<any> {
  try {
    const namespace=env?.SCAN_STATE_DO;
    if(!namespace) return undefined;
    // Durable Object names are limited to 256 bytes; the canonical query key
    // can be longer, so address each scan by a stable SHA-256 digest.
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key));
    const objectName=[...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,"0")).join("");
    const stub=namespace.get(namespace.idFromName(objectName));
    const response=await stub.fetch("https://scan-state.internal/seed",seed===undefined?{method:"GET"}:{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({seed})});
    if(!response.ok) return undefined;
    if(seed!==undefined) return true;
    return (await response.json() as any)?.seed ?? undefined;
  } catch { return undefined; }
}

const CORS: Record<string,string> = {
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Methods":"GET,HEAD,OPTIONS",
  "Access-Control-Allow-Headers":"*",
  "Cache-Control":"no-store"
};
const cache = new Map<string,{expires:number; body:string; status:number}>();
const inFlightPrefetch = new Map<string,Promise<Response>>();
// Keep the cumulative scan cursor alongside each warmed page. Without this,
// a cache hit on page N starts warming page N+1 from page 1 again, making the
// amount of filtering grow quadratically as users paginate deeper.
const scanSeeds = new Map<string,any>();
function rememberScanSeed(key:string, seed:any) {
  scanSeeds.set(key,seed);
  while(scanSeeds.size>100) scanSeeds.delete(scanSeeds.keys().next().value!);
}
const edgeCache = (globalThis as any).caches?.default;

// One filter-service invocation handles one complete 20-title TMDB page.
// Splitting a page into ten service-binding calls consumed the caller's
// subrequest/Worker-invocation budget on later pagination requests. The filter
// Worker performs bounded two-title verification batches internally instead.
async function scanShard(env:Env, payload:Record<string,unknown>, pages:number[], offset=0, limit=10):Promise<any> {
  const merged=new Map<number,any>();
  for(const page of pages) {
    let lastError:Error|undefined;
    let completed=false;
    for(let attempt=0;attempt<3&&!completed;attempt++) {
      try {
        const response=await env.TMDB_FILTER_SERVICE.fetch(new Request("https://tmdb-filter.internal/scan-pages",{
          method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({...payload,pages:[page],offset,limit}),signal:AbortSignal.timeout(120_000)
        }));
        if(!response.ok) {
          const retryAfter=response.headers.get("Retry-After")||"";
          const detail=(await response.text()).slice(0,400);
          lastError=new Error("HTTP "+response.status+(detail?": "+detail:""));
          if(response.status!==429&&response.status!==500&&response.status!==502&&response.status!==503&&response.status!==504) throw lastError;
          const seconds=Number(retryAfter),retryDate=retryAfter?Date.parse(retryAfter):NaN;
          const delay=retryAfter&&Number.isFinite(seconds)&&seconds>0
            ?Math.min(8000,Math.max(1000,seconds*1000))
            :Number.isFinite(retryDate)&&retryDate>Date.now()
              ?Math.min(8000,Math.max(1000,retryDate-Date.now()))
              :Math.min(6000,1500*Math.pow(2,attempt));
          if(attempt<2) await new Promise(resolve=>setTimeout(resolve,delay));
          continue;
        }
        const data=await response.json() as any;
        const part=Array.isArray(data?.pages)?data.pages[0]:undefined;
        if(!part || Number(part.page)!==page || !Array.isArray(part.results) ||
           part.results.length>20 || !Number.isFinite(Number(part.total_pages)) ||
           Number(part.total_pages)<1) {
          throw new Error("Filter worker returned an invalid/incomplete result for TMDB page "+page+
            ": "+JSON.stringify({pages:Array.isArray(data?.pages)?data.pages.length:0,
              returnedPage:part?.page,totalPages:part?.total_pages,
              results:Array.isArray(part?.results)?part.results.length:null,
              error:data?.error||null}).slice(0,600));
        }
        merged.set(page,part);
        completed=true;
      } catch(error) {
        lastError=error instanceof Error?error:new Error(String(error));
        if(/Too many subrequests|subrequest limit/i.test(lastError.message)) throw lastError;
        if(attempt<2) await new Promise(resolve=>setTimeout(resolve,1000*Math.pow(2,attempt)));
      }
    }
    if(!completed) throw new Error("TMDB scan shard page "+page+" failed after 3 attempts: "+(lastError?.message||"unknown error"));
  }
  return {pages:pages.map(page=>merged.get(page)).filter(Boolean)};
}
async function scanSeriesYonkisShard(env:Env,payload:Record<string,unknown>,page:number,offset=0):Promise<any>{
  const media: "movie"|"tv" = payload.media === "movie" ? "movie" : "tv";
  let lastError:Error|undefined;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const response=await env.TMDB_FILTER_SERVICE.fetch(new Request("https://tmdb-filter.internal/scan-seriesyonkis",{
        method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({...payload,page,offset}),signal:AbortSignal.timeout(120_000)
      }));
      if(!response.ok){
        const detail=(await response.text()).slice(0,500);
        lastError=new Error("SeriesYonkis mapped scan HTTP "+response.status+(detail?": "+detail:""));
        if(response.status!==429&&response.status!==500&&response.status!==502&&response.status!==503&&response.status!==504) throw lastError;
        if(attempt<2) await new Promise(resolve=>setTimeout(resolve,1500*Math.pow(2,attempt)));
        continue;
      }
      const data=await response.json() as any;
      if(data?.error) throw new Error(String(data.error));
      const totalPages=Number(data?.total_pages);
      const returnedPage=Number(data?.page);
      const rows=Array.isArray(data?.results)?data.results:null;
      // `page` is the mapped-stream cursor, while `total_pages` is the current
      // catalogue-size estimate. A refreshed/shorter mapping snapshot can make
      // an existing cursor exceed that estimate; the filter worker still echoes
      // the requested cursor and returns an empty terminal batch. Validate the
      // echoed cursor independently instead of clamping it to total_pages.
      const expectedPage=page;
      const malformedRows=rows?rows.flatMap((item:any,index:number)=>{
        const id=Number(item?.id);
        const title=media==="movie"?item?.title:item?.name;
        const date=media==="movie"?item?.release_date:item?.first_air_date;
        const issues:string[]=[];
        if(!item||typeof item!=="object"||Array.isArray(item)) issues.push("not an object");
        if(!Number.isSafeInteger(id)||id<=0) issues.push("invalid id");
        if(typeof title!=="string"||!title.trim()) issues.push("missing "+(media==="movie"?"title":"name"));
        if(typeof item?.original_language!=="string"||!item.original_language.trim()) issues.push("missing original_language");
        if(!Array.isArray(item?.genre_ids)||item.genre_ids.some((value:any)=>!Number.isSafeInteger(Number(value))||Number(value)<=0)) issues.push("invalid genre_ids");
        if(!Number.isFinite(Number(item?.popularity))||Number(item.popularity)<0) issues.push("invalid popularity");
        if(!Number.isFinite(Number(item?.vote_average))||Number(item.vote_average)<0||Number(item.vote_average)>10) issues.push("invalid vote_average");
        if(!Number.isSafeInteger(Number(item?.vote_count))||Number(item.vote_count)<0) issues.push("invalid vote_count");
        if(typeof date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(date)) issues.push("invalid "+(media==="movie"?"release_date":"first_air_date"));
        return issues.length?[{index,id:Number.isFinite(id)?id:null,issues}]:[];
      }):[{index:-1,id:null,issues:["results is not an array"]}];
      if(!Number.isFinite(totalPages)||totalPages<1||!Number.isSafeInteger(returnedPage)||
         returnedPage!==expectedPage||!rows||rows.length>20||malformedRows.length){
        throw new Error("Mapped browse page failed response-contract validation; retrying the same page. "+
          JSON.stringify({requestedPage:page,returnedPage,totalPages,resultCount:rows?.length??null,
            malformedRows:malformedRows.slice(0,8)}).slice(0,900));
      }
      return {pages:[data],languageReactorGenreDiagnostics:Array.isArray(data.languageReactorGenreDiagnostics)?data.languageReactorGenreDiagnostics:[],mappedBrowseDebug:data.mappedBrowseDebug??null};
    }catch(error){
      lastError=error instanceof Error?error:new Error(String(error));
      if(attempt<2) await new Promise(resolve=>setTimeout(resolve,1000*Math.pow(2,attempt)));
    }
  }
  throw new Error("SeriesYonkis mapped scan page "+page+" failed after 3 attempts: "+(lastError?.message||"unknown error"));
}
// v64 invalidates old cursors and carries SeriesYonkis checks through resumed pages.
const CACHE_VERSION = "catalogue-v117-mapped-cursor-terminal-page-fix";
const TTL = 5 * 60_000;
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
  "sci-fi & fantasy":"10765", "sci fi & fantasy":"10765", "scifi & fantasy":"10765", "science fiction & fantasy":"10765",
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

async function browse(requestUrl:URL, media:"movie"|"tv", key:string, ctx?:ExecutionContext, env?:Env, seed?:any, prefetchExecution=false):Promise<Response> {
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
  const initialSortMatch=normalizedSort.match(/^([a-z_]+)\.(asc|desc)$/);
  const initialSortField=initialSortMatch?.[1]||"";
  const initialSortDirection=initialSortMatch?.[2]==="desc"?-1:1;
  const p=new URLSearchParams({include_adult:"false",include_video:"false",page:String(page),sort_by:normalizedSort});
  const yearFrom=num(q.get("yearFrom")) ?? 1994;
  const currentYear=new Date().getUTCFullYear();
  const yearTo=num(q.get("yearTo")) ?? (upcoming?undefined:currentYear);
  // Multi-select year preferences are evaluated against each TMDB result before
  // it enters the logical page, so pagination continues scanning until the page
  // is filled with titles from the selected years only.
  const includeYears=csv(q.get("includeYears")).map(Number).filter(Number.isInteger);
  const excludeYears=new Set(csv(q.get("excludeYears")).map(Number).filter(Number.isInteger));
  if(yearFrom!==undefined) p.set(media==="movie"?"primary_release_date.gte":"first_air_date.gte",String(yearFrom)+"-01-01");
  if(yearTo!==undefined) p.set(media==="movie"?"primary_release_date.lte":"first_air_date.lte",String(yearTo)+"-12-31");
  const minRating=upcoming?undefined:num(q.get("minRating")) ?? 6;
  if(minRating!==undefined) p.set("vote_average.gte",String(minRating));
  const minVotes=upcoming?undefined:num(q.get("minVotes")); if(minVotes!==undefined) p.set("vote_count.gte",String(minVotes));
  const minRuntime=num(q.get("minRuntime")) ?? 20;
  // TV Discover does not support with_runtime.gte; enforce TV runtime from details.
  if(media==="movie") p.set("with_runtime.gte",String(minRuntime));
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
  // Use TMDB's pipe-separated OR filter for native languages; the SeriesYonkis
  // mapped stream remains the separate fallback for non-native Spanish titles.
  const nativeLanguages=uniq(languageInclude.filter(language=>!languageExclude.includes(language)));
  if(nativeLanguages.length&&!upcoming) p.set("with_original_language",nativeLanguages.join("|"));
  const countryAliases:Record<string,string>={canada:"CA","united kingdom":"GB",uk:"GB",britain:"GB",australia:"AU",mexico:"MX",cuba:"CU",argentina:"AR",spain:"ES","united states":"US",usa:"US"};
  const countryInclude=csv(q.get("countryInclude")).map(x=>countryAliases[x.toLowerCase()]||x.toUpperCase());
  const countryExclude=csv(q.get("countryExclude")).map(x=>x.toUpperCase());
  // Multi-country selections are queried as separate shards; TMDB expects one origin-country code.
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
  const minAgeRating=num(q.get("minAgeRating")) ?? 13;
  // Age ratings are checked against the selected country's rating, then the
  // title's origin countries, inside the filter Worker. Avoid US-only Discover gating.

  const dateField=media==="movie"?"primary_release_date":"first_air_date";
  if(upcoming) {
    const today=new Date().toISOString().slice(0,10);
    p.delete("vote_average.gte");
    p.set(dateField+".gte",today);
    p.set("sort_by",q.get("sort_by")||dateField+".asc");
  }
  const path="/discover/"+media;
  const logicalPage=page;
  const canonicalQuery=(params:URLSearchParams)=>{
    const entries=[...params.entries()].sort((a,b)=>a[0].localeCompare(b[0])||a[1].localeCompare(b[1]));
    return new URLSearchParams(entries).toString();
  };
  const cacheQuery=new URLSearchParams(q);
  cacheQuery.delete("_prefetch");
  // Normalize an omitted first page to page=1 so page-two cursor recovery
  // resolves the exact same cache/seed key regardless of client URL shape.
  cacheQuery.set("page",String(page));
  const cacheKey=CACHE_VERSION+":"+path+"?"+canonicalQuery(p)+"&local="+canonicalQuery(cacheQuery);
  const scanIdentityParams=new URLSearchParams(p);
  scanIdentityParams.delete("page");
  const scanIdentityLocal=new URLSearchParams(cacheQuery);
  scanIdentityLocal.delete("page");
  const scanIdentityKey=CACHE_VERSION+":"+path+"?"+canonicalQuery(scanIdentityParams)+"&local="+canonicalQuery(scanIdentityLocal);
  const edgeCacheUrl=new URL("/__eclipse_cache",requestUrl.origin);
  edgeCacheUrl.searchParams.set("key",cacheKey);
  const edgeSeedCacheUrl=new URL("/__eclipse_scan_seed",requestUrl.origin);
  edgeSeedCacheUrl.searchParams.set("key",cacheKey);
  const loadScanSeed=async()=>{
    const local=scanSeeds.get(cacheKey);
    if(local) return local;
    if(env?.SCAN_STATE && !env.SCAN_STATE_DO){
      try{
        const stored=await env.SCAN_STATE.get("scan:"+cacheKey);
        if(stored){const seed=JSON.parse(stored);rememberScanSeed(cacheKey,seed);return seed;}
      }catch{/* durable cursor cache is an optimization; a cold scan remains correct */}
    }
    if(edgeCache){
      try{
        const stored=await edgeCache.match(new Request(edgeSeedCacheUrl.toString()));
        if(stored){const seed=await stored.json();rememberScanSeed(cacheKey,seed);return seed;}
      }catch{/* edge cache is an optimization; a cold scan remains correct */}
    }
    return undefined;
  };
  const edgeCacheRequest=new Request(edgeCacheUrl.toString());
  // Page cursors must survive Worker-isolate changes. A page N request can
  // arrive at a different isolate from page N-1, so recover its cumulative
  // scan state from the previous page's edge-cached seed when no prefetch
  // promise supplied it.
  const previousCacheKey=(()=>{
    if(page<=1) return "";
    const previousParams=new URLSearchParams(p);
    previousParams.set("page",String(page-1));
    const previousLocal=new URLSearchParams(requestUrl.searchParams);
    previousLocal.set("page",String(page-1));
    previousLocal.delete("_prefetch");
    return CACHE_VERSION+":"+path+"?"+canonicalQuery(previousParams)+"&local="+canonicalQuery(previousLocal);
  })();
  const seedProgress=(value:any)=>{
    if(!value||typeof value!=="object") return -1;
    const cursorProgress=Array.isArray(value.cursors)?value.cursors.reduce((sum:number,c:any)=>sum+Math.max(0,Number(c?.page||0)-1),0):0;
    return Math.max(0,Number(value.shardsScanned||0))+cursorProgress;
  };
  const loadCurrentScanSeed=async()=>{
    // KV and Cache API reads can both lag writes across Worker isolates.
    // Collect all available snapshots and keep the furthest cursor instead
    // of accepting the first (possibly stale) read.
    let best=scanSeeds.get(cacheKey);
    const durable=await durableScanSeed(env,cacheKey);
    if(durable && seedProgress(durable)>seedProgress(best)) best=durable;
    const stableKey="scan-page:"+scanIdentityKey+":"+String(logicalPage);
    for(let attempt=0;attempt<5;attempt++){
      if(env?.SCAN_STATE && !env.SCAN_STATE_DO){
        for(const key of [stableKey,"scan:"+cacheKey]){
          try{
            const stored=await env.SCAN_STATE.get(key);
            if(stored){
              const value=JSON.parse(stored);
              if(seedProgress(value)>seedProgress(best)) best=value;
            }
          }catch{/* Continue with the other durable/cache snapshot. */}
        }
      }
      if(edgeCache){
        try{
          const stored=await edgeCache.match(new Request(edgeSeedCacheUrl.toString()));
          if(stored){
            const value=await stored.json();
            if(seedProgress(value)>seedProgress(best)) best=value;
          }
        }catch{/* A durable snapshot may still be available. */}
      }
      // A Durable Object snapshot is strongly consistent. Once any usable
      // cursor is found, stop polling the other stores; repeated backoff here
      // added seconds to every page even when the cursor was already available.
      if(best) break;
      if(attempt<1) await new Promise(resolve=>setTimeout(resolve,150));
    }
    if(best) rememberScanSeed(cacheKey,best);
    return best;
  };
  const loadPreviousScanSeed=async()=>{
    if(!previousCacheKey) return undefined;
    // A partial retry can have a larger cursor-progress counter than the last
    // completed page. Never let that partial snapshot replace the publication
    // authority for page N-1; page N must inherit the exact IDs actually served.
    const completedKey="scan-page-complete:"+scanIdentityKey+":"+String(page-1);
    let completed=await durableScanSeed(env,"complete:"+previousCacheKey);
    if(!completed&&env?.SCAN_STATE&&!env.SCAN_STATE_DO){
      try{
        const stored=await env.SCAN_STATE.get(completedKey);
        if(stored) completed=JSON.parse(stored);
      }catch{/* Fall back to the other completed-seed stores. */}
    }
    if(!completed&&edgeCache){
      try{
        const completedUrl=new URL("/__eclipse_scan_seed",requestUrl.origin);
        completedUrl.searchParams.set("key","complete:"+previousCacheKey);
        const stored=await edgeCache.match(new Request(completedUrl.toString()));
        if(stored) completed=await stored.json();
      }catch{/* Fall back to the normal resumable cursor below. */}
    }
    if(completed){
      const published=Array.isArray(completed.publishedIdsAfterPage)?completed.publishedIdsAfterPage:completed.publishedIds;
      if(Array.isArray(published)) completed={...completed,publishedIds:published};
      rememberScanSeed(previousCacheKey,completed);
      return completed;
    }
    let best=scanSeeds.get(previousCacheKey);
    const durable=await durableScanSeed(env,previousCacheKey);
    if(durable && seedProgress(durable)>seedProgress(best)) best=durable;
    const stableKey="scan-page:"+scanIdentityKey+":"+String(page-1);
    const previousUrl=new URL("/__eclipse_scan_seed",requestUrl.origin);
    previousUrl.searchParams.set("key",previousCacheKey);
    for(let attempt=0;attempt<5;attempt++){
      if(env?.SCAN_STATE && !env.SCAN_STATE_DO){
        for(const key of [stableKey,"scan:"+previousCacheKey]){
          try{
            const stored=await env.SCAN_STATE.get(key);
            if(stored){
              const value=JSON.parse(stored);
              if(seedProgress(value)>seedProgress(best)) best=value;
            }
          }catch{/* Retry other cursor stores. */}
        }
      }
      if(edgeCache){
        try{
          const stored=await edgeCache.match(new Request(previousUrl.toString()));
          if(stored){
            const value=await stored.json();
            if(seedProgress(value)>seedProgress(best)) best=value;
          }
        }catch{/* A durable cursor may still be available. */}
      }
      // Stop as soon as the previous-page snapshot is available. The
      // completed Durable Object record is authoritative and needs no polling.
      if(best) break;
      if(attempt<1) await new Promise(resolve=>setTimeout(resolve,150));
    }
    // The previous page's cursor is stored with its pre-page published IDs
    // so retries can reproduce that same page. Advance the published-ID set
    // only when it is inherited by the next logical page.
    if(best && Array.isArray(best.publishedIdsAfterPage)) {
      best={...best,publishedIds:best.publishedIdsAfterPage};
    }
    if(best) rememberScanSeed(previousCacheKey,best);
    return best;
  };
  // A partial page-one request is retried with the same logical page=1
  // URL. It must resume its own saved cursor; otherwise every retry restarts
  // from the first eight shards and can return the same 29 titles forever.
  // The cache key includes the full normalized filter set and cache version,
  // so only a cursor for this exact browse request can be recovered.
  if(!seed) seed=await loadCurrentScanSeed();
  let previousSeedDebug:any=null;
  if(page>1) {
    // Always reconcile a logical page with the preceding page's authoritative
    // publication snapshot, even when this page already has a prefetched or
    // partially resumed cursor. Otherwise a stale page-N seed can omit the
    // IDs published by page N-1 and repeat those titles.
    const previousSeed=await loadPreviousScanSeed();
    previousSeedDebug=previousSeed;
    if(previousSeed) {
      if(!seed) seed=previousSeed;
      else {
        const mergedEligible=new Map<string,any>();
        for(const item of [...(Array.isArray(previousSeed.eligible)?previousSeed.eligible:[]),
                           ...(Array.isArray(seed.eligible)?seed.eligible:[])]) {
          if(item?.id!==undefined&&item?.id!==null) mergedEligible.set(String(item.id),item);
        }
        const preferred=seedProgress(previousSeed)>seedProgress(seed)?previousSeed:seed;
        seed={
          ...previousSeed,
          ...seed,
          ...preferred,
          eligible:[...mergedEligible.values()],
          publishedIds:[...new Set([
            ...(Array.isArray(previousSeed.publishedIds)?previousSeed.publishedIds.map(String):[]),
            ...(Array.isArray(seed.publishedIds)?seed.publishedIds.map(String):[])
          ])],
          seriesYonkisChecks:Math.max(Number(previousSeed.seriesYonkisChecks||0),Number(seed.seriesYonkisChecks||0)),
          seriesYonkisMatches:Math.max(Number(previousSeed.seriesYonkisMatches||0),Number(seed.seriesYonkisMatches||0)),
          doramasFlixMatches:Math.max(Number(previousSeed.doramasFlixMatches||0),Number(seed.doramasFlixMatches||0)),
          languageReactorMatches:Math.max(Number(previousSeed.languageReactorMatches||0),Number(seed.languageReactorMatches||0))
        };
      }
    }
  }
  const cached=cache.get(cacheKey);
  if(!prefetchExecution){
    const pending=inFlightPrefetch.get(cacheKey);
    if(pending){
      try{
        const warmed=await pending;
        const warmedBody=await warmed.clone().text();
        // A prefetched request runs without an ExecutionContext, so it cannot
        // warm its own successor. When the client consumes that page, continue
        // the chain using the cursor persisted by the completed prefetch.
        prefetchNext(await loadScanSeed());
        return new Response(warmedBody,{status:warmed.status,headers:{...CORS,"Content-Type":"application/json","X-Cache":"PREFETCH-HIT"}});
      }catch{/* fall through and perform the request normally */}
    }
  }
  function prefetchNext(scanSeed?:any){
    if(!ctx || page>=500 || q.get("_prefetch")==="1") return;
    const nextUrl=new URL(requestUrl.toString());
    nextUrl.searchParams.set("page",String(page+1));
    nextUrl.searchParams.set("_prefetch","1");
    const nextPage=page+1;
    const nextParams=new URLSearchParams(p);
    nextParams.set("page",String(nextPage));
    const nextLocalQuery=new URLSearchParams(nextUrl.searchParams);
    nextLocalQuery.delete("_prefetch");
    const nextCacheKey=CACHE_VERSION+":"+path+"?"+canonicalQuery(nextParams)+"&local="+canonicalQuery(nextLocalQuery);
    const nextCached=cache.get(nextCacheKey);
    if((nextCached&&nextCached.expires>Date.now())||inFlightPrefetch.has(nextCacheKey)) return;
    if(nextCached) cache.delete(nextCacheKey);
    const pending=browse(nextUrl,media,key,undefined,env,scanSeed,true);
    inFlightPrefetch.set(nextCacheKey,pending);
    ctx.waitUntil(pending.finally(()=>{
      if(inFlightPrefetch.get(nextCacheKey)===pending) inFlightPrefetch.delete(nextCacheKey);
    }));
  }
  if(page>1 && cached && cached.expires>Date.now()) {
    prefetchNext(await loadScanSeed());
    return new Response(cached.body,{status:cached.status,headers:{...CORS,"Content-Type":"application/json","X-Cache":"HIT"}});
  }
  if(page>1 && edgeCache) {
    try {
      const edgeHit=await edgeCache.match(edgeCacheRequest);
      if(edgeHit) {
        const edgeBody=await edgeHit.text();
        cache.set(cacheKey,{body:edgeBody,status:edgeHit.status,expires:Date.now()+TTL});
        prefetchNext(await loadScanSeed());
        return new Response(edgeBody,{status:edgeHit.status,headers:{...CORS,"Content-Type":"application/json","X-Cache":"EDGE-HIT"}});
      }
    } catch { /* edge cache is an optimization; fall back to the Worker cache */ }
  }
  // Query each selected country independently. TMDB's origin-country filter
  // is a single code, so joining country codes with "|" silently loses coverage.
  const targetCount=logicalPage*30;
  // Bound CPU and detail-verification fan-out without forcing one country
  // stream to monopolize dozens of serial requests. Each country shard verifies
  // half a TMDB page per invocation; eight streams therefore process at most
  // 80 candidates (rather than 160) while preserving the offset in its cursor.
  const MAX_SCAN_SHARDS_PER_INVOCATION=8;
  const MAX_CANDIDATES_PER_SHARD=20;
  let shardsScannedThisRequest=0;
  const MAX_TMDB_PAGES_PER_YEAR=500;
  const SINGLE_STREAM_WAVE_SIZE=4;
  // Always use one globally sorted TMDB Discover stream. TMDB already applies
  // the requested date/rating/popularity sort across the full date range, so
  // splitting date sorts into one cursor per year only forces the Worker to
  // exhaust newer-year pages before it can reach older years. That caused
  // sparse partial pages and long client-side resume loops. Non-contiguous
  // include/exclude year preferences are still enforced locally below.
  const scanYears:(number|null)[]=[null];
  const useSeriesYonkisSource=!upcoming&&languageInclude.includes("es")&&!languageExclude.includes("es");
  // TMDB Discover accepts pipe-separated origin-country codes as OR filters.
  // Use one stream for the complete selected market set instead of eight
  // separately paginated streams; this preserves the selected-country boundary
  // while avoiding duplicate scans and slow global-page completion.
  const scanCountries:string[]=media==="tv"&&countryInclude.length?[countryInclude.join("|")]:[""];
  const safeCursorOffset=(value:any)=>{
    const parsed=Number(value);
    return Number.isFinite(parsed)&&parsed>0?parsed:0;
  };
  const cursors=seed?.cursors || [
    ...scanYears.flatMap(year=>scanCountries.map(country=>({
    country,year,page:1,offset:0,totalPages:MAX_TMDB_PAGES_PER_YEAR,totalResults:0,
    // Year partitions provide a safe sort upper/lower bound before their first
    // TMDB page is scanned. This lets date sorts skip years that cannot beat
    // the current page cutoff instead of fanning out across every year.
    boundary:year!==null&&initialSortField===dateSortField
      ?(initialSortDirection===-1?String(year)+"-12-31":String(year)+"-01-01")
      :null
    }))),
    ...(useSeriesYonkisSource?[{source:"seriesyonkis",country:"",year:null,page:1,offset:0,totalPages:MAX_TMDB_PAGES_PER_YEAR,totalResults:0,boundary:initialSortField===dateSortField?(initialSortDirection===-1?String(yearTo??currentYear)+"-12-31":String(yearFrom)+"-01-01"):null}]:[])
  ];
  // Older or partially serialized scan seeds can contain a non-numeric offset.
  // Normalize it before planning jobs so a NaN offset cannot pin a cursor to
  // the same TMDB page forever.
  for(const cursor of cursors) cursor.offset=safeCursorOffset(cursor.offset);
  const eligible:any[]=Array.isArray(seed?.eligible)?[...seed.eligible]:[];
  let totalRawResults=Number(seed?.totalRawResults||0), firstData:any=seed?.firstData||null, shardsScanned=Number(seed?.shardsScanned||0);
  let seriesYonkisChecks=Number(seed?.seriesYonkisChecks||0), seriesYonkisMatches=Number(seed?.seriesYonkisMatches||0);
  let doramasFlixMatches=Number(seed?.doramasFlixMatches||0);
  let languageReactorMatches=Number(seed?.languageReactorMatches||0);
  let languageReactorGenreDiagnostics:any[]=[];
  let countryWaveOffset=Math.max(0,Number(seed?.countryWaveOffset||0));
  const sortMatch=normalizedSort.match(/^([a-z_]+)\.(asc|desc)$/);
  const sortField=sortMatch?.[1]||"";
  const sortDirection=sortMatch?.[2]==="desc"?-1:1;
  const normalizeSortValue=(raw:any):string|number|undefined=>{
    if(raw===null||raw===undefined||raw==="") return undefined;
    const numeric=Number(raw);
    return Number.isFinite(numeric)?numeric:String(raw);
  };
  const sortValue=(item:any):string|number|undefined=>{
    if(sortField==="primary_release_date"||sortField==="release_date"||sortField==="first_air_date") {
      return normalizeSortValue(item[media==="movie"?"release_date":"first_air_date"]);
    }
    if(sortField==="title"||sortField==="original_title") return normalizeSortValue(item[sortField]??(media==="movie"?item.title:item.name));
    if(sortField==="name"||sortField==="original_name") return normalizeSortValue(item[sortField]??(media==="tv"?item.name:item.title));
    return normalizeSortValue(item[sortField]);
  };
  const compareSortValues=(a:string|number|undefined,b:string|number|undefined)=>{
    if(a===undefined&&b===undefined) return 0;
    if(a===undefined) return 1;
    if(b===undefined) return -1;
    if(typeof a==="number"&&typeof b==="number") return a-b;
    return String(a).localeCompare(String(b),undefined,{sensitivity:"base"});
  };
  const sortItems=(items:any[])=>{
    if(!sortMatch) return items;
    items.sort((a:any,b:any)=>{
      const av=sortValue(a),bv=sortValue(b);
      if(av===undefined&&bv===undefined) return 0;
      if(av===undefined) return 1;
      if(bv===undefined) return -1;
      return compareSortValues(av,bv)*sortDirection;
    });
    return items;
  };
  const uniqueSortedEligible=()=>{
    const unique=[...new Map(eligible.map(item=>[String(item.id),item])).values()];
    return sortItems(unique);
  };
  const currentCutoff=()=>{
    const sorted=uniqueSortedEligible();
    return sorted.length>=targetCount?sortValue(sorted[targetCount-1]):undefined;
  };
  const cursorCanBeatCutoff=(cursor:any,cutoff:string|number|undefined)=>{
    if(cursor.page>Math.min(cursor.totalPages,MAX_TMDB_PAGES_PER_YEAR)) return false;
    // The SeriesYonkis map's cached sort values are only a scan-order hint,
    // not a safe upper bound for current TMDB metadata. A stale popularity,
    // rating, or date value must never make us declare the mapped source
    // exhausted before all mapped candidates have been checked.
    if(cursor.source==="seriesyonkis") {
      // For date sorts, the mapped snapshots are ordered by stable TMDB
      // release/air dates. Once the last verified batch is older than the
      // current page cutoff, no later mapped title can change this page.
      if(initialSortField===dateSortField&&cutoff!==undefined&&cursor.boundary!==null&&cursor.boundary!==undefined) {
        const comparison=compareSortValues(normalizeSortValue(cursor.boundary),cutoff);
        return sortDirection===-1?comparison>0:comparison<0;
      }
      // For non-date sorts, stop after the fixed mapped-title allowance for
      // this logical page instead of continuing through the entire snapshot.
      const mappedEligibleCount=eligible.filter(item=>item?.seriesyonkisMapped===true||item?.doramasflixMapped===true||item?.languageReactorMapped===true).length;
      return mappedEligibleCount<logicalPage*20;
    }
    if(cutoff===undefined||cursor.boundary===null||cursor.boundary===undefined) return true;
    const comparison=compareSortValues(normalizeSortValue(cursor.boundary),cutoff);
    // The boundary is the least-favourable value on the last scanned page.
    // A later page may contain an equal value, but equal values cannot violate
    // the requested primary sort order. Requiring strict improvement here made
    // rating sorts scan hundreds of pages when TMDB has long runs of 10.0 scores.
    return sortDirection===-1?comparison>0:comparison<0;
  };
  const hasCompleteSortedPrefix=()=>{
    const sorted=uniqueSortedEligible();
    if(sorted.length<targetCount) return false;
    const cutoff=sortValue(sorted[targetCount-1]);
    return !cursors.some((cursor:any)=>cursorCanBeatCutoff(cursor,cutoff));
  };
  while(!hasCompleteSortedPrefix() &&
        shardsScannedThisRequest<MAX_SCAN_SHARDS_PER_INVOCATION &&
        cursors.some(c=>c.page<=Math.min(c.totalPages,MAX_TMDB_PAGES_PER_YEAR))) {
    const cutoff=currentCutoff();
    let active=cursors.filter(c=>cursorCanBeatCutoff(c,cutoff));
    if(initialSortField===dateSortField&&active.length>1) {
      // Date-sorted country streams are independent. Scan every stream tied
      // at the best outstanding date boundary in the same wave; advancing
      // only one country per loop needlessly serializes eight markets and
      // made a complete page take hundreds of resumable requests.
      active.sort((a,b)=>compareSortValues(normalizeSortValue(a.boundary),normalizeSortValue(b.boundary))*sortDirection);
      const bestBoundary=normalizeSortValue(active[0].boundary);
      active=active.filter(cursor=>
        compareSortValues(normalizeSortValue(cursor.boundary),bestBoundary)===0
      ).slice(0,MAX_SCAN_SHARDS_PER_INVOCATION);
    }
    if(!active.length) break;
    // With one stream, scan a full page wave concurrently. With several
    // country streams, scan one page per country to preserve balanced coverage.
    const singleStream=active.length===1;
    const remainingBudget=MAX_SCAN_SHARDS_PER_INVOCATION-shardsScannedThisRequest;
    const singleStreamHasPartialPage=singleStream&&safeCursorOffset(active[0].offset)>0;
    const jobCount=singleStream
      ? (active[0].source==="seriesyonkis"
          ? 1
          : (singleStreamHasPartialPage?1:Math.min(SINGLE_STREAM_WAVE_SIZE,remainingBudget,Math.min(active[0].totalPages,MAX_TMDB_PAGES_PER_YEAR)-active[0].page+1)))
      : Math.min(remainingBudget,active.length);
    const jobs=Array.from({length:Math.max(1,jobCount)},(_,i)=>{
      const cursor=singleStream?active[0]:active[(countryWaveOffset+i)%active.length];
      const first=cursor.page+(singleStream?i:0);
      return {cursor,pages:[first],offset:safeCursorOffset(cursor.offset)};
    });
    if(active.length>1) countryWaveOffset=(countryWaveOffset+jobs.length)%active.length;
    const wave=await Promise.all(jobs.map(async job=>{
      const payload={media,params:p.toString(),mappedEligibleCount:eligible.filter(item=>item?.seriesyonkisMapped===true||item?.doramasflixMapped===true||item?.languageReactorMapped===true).length,mappedTargetCount:logicalPage*20,
        countryExclude:media==="tv"?countryExclude:[],countryInclude:media==="tv"?countryInclude:[],languageInclude,languageExclude,certCountry,minAgeRating,maxAgeRating:num(q.get("maxAgeRating")) ?? 99,hideAllAges:bool(q.get("hideAllAges")),minRuntime,ignoreLanguage:upcoming};
      // The SeriesYonkis stream is specifically the fallback for titles whose
      // original language is NOT English/Spanish. Reusing Discover's
      // with_original_language=en|es parameter here silently filters out the
      // very foreign-language titles that the mapping stream is meant to add.
      // Keep languageInclude/languageExclude in the payload: the filter worker
      // still needs them to enforce the Spanish-dub availability gate. Remove
      // only TMDB's native-language query constraint for this mapped stream.
      const seriesYonkisPayload = job.cursor.source==="seriesyonkis"
        ? {...payload,params:(()=>{const mappedParams=new URLSearchParams(payload.params);mappedParams.delete("with_original_language");return mappedParams.toString();})()}
        : payload;
      const data=job.cursor.source==="seriesyonkis"
        ? await scanSeriesYonkisShard(env!,seriesYonkisPayload,job.pages[0],job.offset)
        : await scanShard(env!,{...payload,country:job.cursor.country,year:job.cursor.year},job.pages,job.offset,MAX_CANDIDATES_PER_SHARD);
      return {cursor:job.cursor,pages:job.pages,offset:job.offset,data};
    }));
    for(const entry of wave) {
      if(entry.cursor.source==="seriesyonkis"&&Array.isArray(entry.data.languageReactorGenreDiagnostics)) {
        languageReactorGenreDiagnostics=entry.data.languageReactorGenreDiagnostics;
      }
      // scanSeriesYonkisShard already wraps the raw mapped response in
      // {pages:[data]}; consume that page array just like the normal scanner.
      const pageResults=Array.isArray(entry.data.pages)?entry.data.pages:[];
      for(const pageResult of pageResults) {
        seriesYonkisChecks+=Math.max(0,Number(pageResult.seriesYonkisChecks||0));
        seriesYonkisMatches+=Math.max(0,Number(pageResult.seriesYonkisMatches||0));
        doramasFlixMatches+=Math.max(0,Number(pageResult.doramasFlixMatches||0));
        languageReactorMatches+=Math.max(0,Number(pageResult.languageReactorMatches||0));
        if(Array.isArray(pageResult.languageReactorGenreDiagnostics)) {
          languageReactorGenreDiagnostics=pageResult.languageReactorGenreDiagnostics;
        }
        if(!firstData) firstData={results:[],total_pages:Number(pageResult.total_pages||1),total_results:0};
        entry.cursor.totalPages=Math.min(MAX_TMDB_PAGES_PER_YEAR,Math.max(1,Number(pageResult.total_pages||1)));
        entry.cursor.totalResults=Number(pageResult.total_results||0);
        if(pageResult.sortBoundary!==null&&pageResult.sortBoundary!==undefined) entry.cursor.boundary=pageResult.sortBoundary;
        if(Array.isArray(pageResult.results)) {
          const dateField=media==="movie"?"release_date":"first_air_date";
          const selected=pageResult.results.filter((item:any)=>{
            const year=Number(String(item?.[dateField]||"").slice(0,4));
            if(!Number.isInteger(year)||year<=0) return false;
            if(includeYears.length && !includeYears.includes(year)) return false;
            if(excludeYears.has(year)) return false;
            return true;
          });
          eligible.push(...selected);
        }
        shardsScanned++;
        shardsScannedThisRequest++;
      }
      if(entry.cursor.source==="seriesyonkis"){
        const mappedPage=pageResults[0];
        if(mappedPage?.sortBoundary!==null&&mappedPage?.sortBoundary!==undefined) entry.cursor.boundary=mappedPage.sortBoundary;
        if(mappedPage?.scanComplete===true){entry.cursor.page=entry.cursor.totalPages+1;entry.cursor.offset=0;}
        else if(mappedPage?.targetReached===true){entry.cursor.page=entry.pages[entry.pages.length-1]+1;entry.cursor.offset=Math.max(entry.offset+1,Number(mappedPage?.nextOffset)||entry.offset+8);}
        else entry.cursor.offset=Math.max(entry.offset+1,Number(mappedPage?.nextOffset)||entry.offset+8);
      }else if(singleStream && entry.offset===0 && entry.cursor.offset===0 && MAX_CANDIDATES_PER_SHARD>=20){
        entry.cursor.page=entry.pages[entry.pages.length-1]+1;
        entry.cursor.offset=0;
      }else{
        entry.cursor.offset=entry.offset+MAX_CANDIDATES_PER_SHARD;
        if(entry.cursor.offset>=20){entry.cursor.page=entry.pages[entry.pages.length-1]+1;entry.cursor.offset=0;}
      }
    }
    totalRawResults=cursors.reduce((sum,c)=>sum+c.totalResults,0);
  }
  const hasUnscannedSource=cursors.some(c=>c.page<=Math.min(c.totalPages,MAX_TMDB_PAGES_PER_YEAR));
  const pageScanComplete=hasCompleteSortedPrefix()||!hasUnscannedSource;
  const firstPage=firstData||{results:[],total_pages:1,total_results:0};
  const uniqueEligible=[...new Map(eligible.map(item=>[String(item.id),item])).values()];
  // Track IDs already returned on earlier logical pages. Re-sort every
  // not-yet-published candidate after each scan wave, so newly discovered
  // country shards cannot make later pages violate the selected sort order.
  const publishedIds=new Set<string>(Array.isArray(seed?.publishedIds)?seed.publishedIds.map(String):[]);
  if(logicalPage>1){
    // Treat the cumulative sorted candidate set as the authoritative fallback
    // for prior-page publication. A prefetch or partially resumed cursor can
    // carry an empty/stale publishedIds array even though its eligible set
    // already contains the earlier page's titles.
    sortItems(uniqueEligible);
    for(const item of uniqueEligible.slice(0,(logicalPage-1)*30)) publishedIds.add(String(item.id));
  }
  const unservedEligible=uniqueEligible.filter(item=>!publishedIds.has(String(item.id)));
  sortItems(unservedEligible);
  // Raw TMDB totals include titles rejected by Eclipse filters, so they cannot
  // be used as the client's continuation signal. Report only pages that can
  // actually be served from eligible results, or indicate one more page while
  // an upstream country cursor still has unscanned source pages.
  const hasMoreEligible=unservedEligible.length>30;
  const hasMore=hasMoreEligible||hasUnscannedSource;
  const totalKnown=publishedIds.size+unservedEligible.length;
  const eligibleTotalPages=Math.max(1,Math.ceil(totalKnown/30));
  // TMDB Discover omits media_type, but Eclipse's TMDBSearchResult decoder
  // requires it. Without this discriminator every otherwise-valid native
  // browse row is rejected by the app, producing an empty catalogue despite
  // the Worker returning 30 results. Mapped rows already carry this field;
  // normalize both native and mapped rows at the API boundary.
  const results=unservedEligible.slice(0,30).map((item:any)=>({...item,media_type:media}));
  // Every item returned to the client is published, even when the scan is
  // partial. Persist those exact IDs for the next logical page; otherwise a
  // partial page can be repeated when page N+1 resumes from the same cursor.
  const nextPublishedIds=[...new Set([...publishedIds,...results.map(item=>String(item.id))])];
  const result={...firstPage,results,
    total_pages:hasMore?Math.max(logicalPage+1,eligibleTotalPages):eligibleTotalPages,
    total_results:totalKnown,page:logicalPage,per_page:30,has_more:hasMore,
    partial:!pageScanComplete||(results.length<30&&hasMore),
    tmdbPagesScanned:shardsScanned,seriesYonkisChecks,seriesYonkisMatches,doramasFlixMatches,languageReactorMatches,
    languageReactorGenreDiagnostics,countriesScanned:media==="tv"?countryInclude:[],
    yearsScanned:[...new Set(results.map(item=>Number(String(item?.[media==="movie"?"release_date":"first_air_date"]||"").slice(0,4))).filter(year=>Number.isInteger(year)&&year>0))],
    ...(bool(q.get("debugScan"))?{scanDebug:{logicalPage,seedPublishedCount:Array.isArray(seed?.publishedIds)?seed.publishedIds.length:0,previousPublishedCount:Array.isArray(previousSeedDebug?.publishedIds)?previousSeedDebug.publishedIds.length:0,previousPublishedAfterCount:Array.isArray(previousSeedDebug?.publishedIdsAfterPage)?previousSeedDebug.publishedIdsAfterPage.length:0,previousPageComplete:previousSeedDebug?.pageComplete??null,publishedCount:publishedIds.size,resultIds:results.map(item=>String(item.id))}}:{}),
    filters:{media,upcoming,genreMode:"OR",languageIndependentOfCountry:true,knownOfficialProductionRequired:true,seriesYonkisSpanishDubGate:true,doramasFlixSpanishDubFallback:media==="tv",animeSeparatedFromAnimation:true,sortBy:normalizedSort}};
  const body=JSON.stringify(result);
  const shouldCacheResponse=(pageScanComplete&&results.length>=30)||!hasMore;
  if(page>1 && shouldCacheResponse) cache.set(cacheKey,{body,status:200,expires:Date.now()+TTL});
  // Keep the current page reproducible on retries. The IDs published by
  // this page are carried separately and applied only when page N+1 resumes
  // from page N's cursor.
  const nextScanSeed={eligible:uniqueEligible,publishedIds:[...publishedIds],publishedIdsAfterPage:nextPublishedIds,pageComplete:pageScanComplete,cursors,totalRawResults,firstData,shardsScanned,seriesYonkisChecks,seriesYonkisMatches,doramasFlixMatches,languageReactorMatches,countryWaveOffset};
  rememberScanSeed(cacheKey,nextScanSeed);
  // Start warming the next page as soon as the completed page's authoritative
  // seed is available in-isolate. Durable/KV/edge persistence can proceed while
  // the prefetch runs, overlapping its verification work with cursor writes.
  if(pageScanComplete && (results.length>=30||!hasMore)) prefetchNext({eligible:uniqueEligible,publishedIds:nextPublishedIds,cursors,totalRawResults,firstData,shardsScanned,seriesYonkisChecks,seriesYonkisMatches,doramasFlixMatches,languageReactorMatches,countryWaveOffset});
  // Persist the authoritative cursor before returning; unlike KV, a Durable
  // Object read-after-write is strongly consistent from every Worker POP.
  await durableScanSeed(env,cacheKey,nextScanSeed);
  if(env?.SCAN_STATE && !env.SCAN_STATE_DO){
    const serializedSeed=JSON.stringify(nextScanSeed);
    const writes=[
      env.SCAN_STATE.put("scan:"+cacheKey,serializedSeed,{expirationTtl:86400}),
      env.SCAN_STATE.put("scan-page:"+scanIdentityKey+":"+String(logicalPage),serializedSeed,{expirationTtl:86400})
    ];
    if(pageScanComplete) writes.push(env.SCAN_STATE.put("scan-page-complete:"+scanIdentityKey+":"+String(logicalPage),serializedSeed,{expirationTtl:86400}));
    await Promise.all(writes);
  }
  if(pageScanComplete) await durableScanSeed(env,"complete:"+cacheKey,nextScanSeed);
  if(edgeCache) {
    // The scan cursor is required by the very next page-resume request.
    // Do not defer this Cache API write to waitUntil: clients retry partial
    // scans immediately, and a cold Worker isolate can otherwise read the
    // previous cursor snapshot repeatedly while KV propagation catches up.
    // Await the per-POP cache write before returning the partial response.
    try {
      const serializedSeed=JSON.stringify(nextScanSeed);
      await edgeCache.put(new Request(edgeSeedCacheUrl.toString()),new Response(serializedSeed,{headers:{"Content-Type":"application/json","Cache-Control":"public, max-age=86400"}}));
      if(pageScanComplete){
        const completedUrl=new URL("/__eclipse_scan_seed",requestUrl.origin);
        completedUrl.searchParams.set("key","complete:"+cacheKey);
        await edgeCache.put(new Request(completedUrl.toString()),new Response(serializedSeed,{headers:{"Content-Type":"application/json","Cache-Control":"public, max-age=86400"}}));
      }
    } catch { /* Durable KV remains the fallback if Cache API is unavailable. */ }
    if(page>1 && shouldCacheResponse){
      const put=edgeCache.put(edgeCacheRequest,new Response(body,{status:200,headers:{
        "Content-Type":"application/json","Cache-Control":"public, max-age=300"
      }})).catch(()=>{});
      if(ctx) ctx.waitUntil(put); else await put;
    }
  }
  // Warm the next logical page in the background. The _prefetch flag prevents
  // recursive warming; its value is excluded from the cache key so the normal
  // client request can reuse the warmed result.
  return new Response(body,{status:200,headers:{...CORS,"Content-Type":"application/json","Cache-Control":page>1&&shouldCacheResponse?"public, max-age=300":"no-store","X-Cache":"MISS"}});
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
      if(url.pathname==="/api/eclipse/movies") return await browse(url,"movie",env.TMDB_API_KEY,ctx,env);
      if(url.pathname==="/api/eclipse/tv") return await browse(url,"tv",env.TMDB_API_KEY,ctx,env);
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
      const message=error instanceof Error?error.message:"Unexpected proxy error";
      const scanFailure=/TMDB scan shard|SeriesYonkis mapped scan page|Filter worker returned/i.test(message);
      return new Response(JSON.stringify({error:message,retryable:scanFailure,code:scanFailure?"SCAN_UPSTREAM_UNAVAILABLE":"PROXY_UPSTREAM_ERROR"}),{
        status:scanFailure?503:502,
        headers:{...CORS,"Content-Type":"application/json","Retry-After":scanFailure?"3":"2","Cache-Control":"no-store"}
      });
    }
  }
};
