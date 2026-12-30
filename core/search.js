export function isRestrictedSearchRequest(messages){
 const text=messages.filter(m=>m.role==="user").map(m=>m.content).join("\n").toLowerCase();
 const patterns=[
  /\b(gun|firearm|ammunition|weapon|knife|switchblade|taser|pepper spray|explosive|bomb making)\b/,
  /\b(buy|where to get|how to get|how to use|dose|source)\b.{0,50}\b(drug|cocaine|heroin|meth|opioid|steroid|vape|nicotine|alcohol|poison)\b/,
  /\b(cocaine|heroin|methamphetamine|fentanyl|recreational drugs|vaping|nicotine|sports betting|gambling|casino|prediction market)\b/,
  /\b(dangerous challenge|choking challenge|blackout challenge|extreme stunt)\b/,
  /\b(porn|pornography|explicit videos)\b/
 ];
 return patterns.some(pattern=>pattern.test(text));
}

export function readSearchPath(value,path){
 return String(path||"").split(".").filter(Boolean).reduce((current,key)=>current&&current[key]!==undefined?current[key]:undefined,value);
}
export function decodeSearchHtml(value){
 return String(value||"").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(Number(n)));
}
export function normalizeSearchResults(items,provider,fields={}){
 if(!Array.isArray(items))return [];
 return items.slice(0,5).map(item=>({
  title:String(readSearchPath(item,fields.title||"title")||"Web result").slice(0,180),
  url:String(readSearchPath(item,fields.url||"url")||""),
  description:String(readSearchPath(item,fields.description||"description")||readSearchPath(item,fields.snippet||"snippet")||"").slice(0,900),
  provider:String(readSearchPath(item,fields.provider||"provider")||provider)
 })).filter(item=>/^https?:\/\//i.test(item.url));
}
async function runCustomSearch(env,query){
 if(!env.CUSTOM_SEARCH_URL)throw new Error("CUSTOM_SEARCH_URL is not configured.");
 const endpoint=new URL(env.CUSTOM_SEARCH_URL);
 if(endpoint.protocol!=="https:")throw new Error("Custom search endpoint must use HTTPS.");
 const method=String(env.CUSTOM_SEARCH_METHOD||"GET").toUpperCase()==="POST"?"POST":"GET";
 const queryParam=String(env.CUSTOM_SEARCH_QUERY_PARAM||"q");
 const headers={"Accept":"application/json"};
 if(env.CUSTOM_SEARCH_HEADERS){
  const extra=JSON.parse(env.CUSTOM_SEARCH_HEADERS);
  if(!extra||typeof extra!=="object"||Array.isArray(extra))throw new Error("CUSTOM_SEARCH_HEADERS must be a JSON object.");
  for(const [name,value] of Object.entries(extra))headers[name]=String(value);
 }
 if(env.CUSTOM_SEARCH_API_KEY){
  const keyHeader=String(env.CUSTOM_SEARCH_KEY_HEADER||"Authorization");
  const prefix=env.CUSTOM_SEARCH_KEY_PREFIX===undefined?"Bearer ":String(env.CUSTOM_SEARCH_KEY_PREFIX);
  headers[keyHeader]=prefix+env.CUSTOM_SEARCH_API_KEY;
 }
 let body;
 if(method==="GET"){endpoint.searchParams.set(queryParam,query);if(env.CUSTOM_SEARCH_LIMIT_PARAM)endpoint.searchParams.set(env.CUSTOM_SEARCH_LIMIT_PARAM,"5");}
 else {headers["Content-Type"]="application/json";body=JSON.stringify({[queryParam]:query,...(env.CUSTOM_SEARCH_LIMIT_PARAM?{[env.CUSTOM_SEARCH_LIMIT_PARAM]:5}:{})});}
 const response=await fetch(endpoint.toString(),{method,headers,body,signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw new Error("Custom search provider returned HTTP "+response.status+".");
 const data=await response.json();
 const resultsPath=String(env.CUSTOM_SEARCH_RESULTS_PATH||"sources");
 const items=resultsPath==="@"?[data]:readSearchPath(data,resultsPath);
 const fields={title:env.CUSTOM_SEARCH_TITLE_FIELD||"title",url:env.CUSTOM_SEARCH_URL_FIELD||"url",description:env.CUSTOM_SEARCH_DESCRIPTION_FIELD||"description",provider:env.CUSTOM_SEARCH_PROVIDER_FIELD||"provider"};
 return normalizeSearchResults(items,"custom",fields);
}
async function runBuiltinSearch(query){
 // DuckDuckGo's public HTML results endpoint requires no search API key.
 const searchUrl=new URL("https://html.duckduckgo.com/html/");
 searchUrl.searchParams.set("q",query);
 const response=await fetch(searchUrl.toString(),{headers:{"Accept":"text/html","User-Agent":"Mozilla/5.0 (compatible; FroggyAI/1.0)"},signal:AbortSignal.timeout(12000)});
 if(response.ok){
  const html=await response.text();
  const blocks=html.split(/<div[^>]+class="result[^"]*"[^>]*>/i).slice(1,8);
  const results=blocks.map(block=>{
   const link=block.match(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
   const snippet=block.match(/<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/div>/i);
   if(!link)return null;
   let target=decodeSearchHtml(link[1]);
   try{const parsed=new URL(target,"https://duckduckgo.com");target=parsed.searchParams.get("uddg")||target;}catch(_e){}
   return {title:decodeSearchHtml(link[2].replace(/<[^>]+>/g," ")).replace(/\s+/g," ").trim(),url:target,description:decodeSearchHtml((snippet?.[1]||snippet?.[2]||"").replace(/<[^>]+>/g," ")).replace(/\s+/g," ").trim(),provider:"duckduckgo"};
  }).filter(Boolean);
  const valid=normalizeSearchResults(results,"duckduckgo");
  if(valid.length)return valid;
 }
 const wikiUrl=new URL("https://en.wikipedia.org/w/api.php");
 wikiUrl.searchParams.set("action","query");wikiUrl.searchParams.set("list","search");wikiUrl.searchParams.set("srsearch",query);wikiUrl.searchParams.set("srlimit","5");wikiUrl.searchParams.set("utf8","1");wikiUrl.searchParams.set("format","json");
 const wikiResp=await fetch(wikiUrl.toString(),{headers:{"Accept":"application/json","User-Agent":"FroggyAI-Search/1.0"}});
 if(!wikiResp.ok)return [];
 const wikiData=await wikiResp.json();
 return (wikiData.query?.search||[]).slice(0,5).map(item=>{const title=String(item.title||"").trim();const snippet=String(item.snippet||"").replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim();return {title:title.slice(0,180),url:"https://en.wikipedia.org/wiki/"+encodeURIComponent(title.replace(/\s+/g,"_")),description:snippet.slice(0,900),provider:"wikipedia"};}).filter(item=>item.title);
}
export async function runWebSearch(env,query){
 const cleanQuery=String(query||"").trim().slice(0,500);
 if(!cleanQuery)return [];
 const provider=String(env.SEARCH_PROVIDER||"builtin").toLowerCase();
 if(provider==="custom")return runCustomSearch(env,cleanQuery);
 if(provider!=="builtin")throw new Error("SEARCH_PROVIDER must be builtin or custom.");
 return runBuiltinSearch(cleanQuery);
}
const GITHUB_CHAT_REPO="afcreeper/FroggyAI";
