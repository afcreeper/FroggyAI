import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";
import { timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.WEB_FETCH_PROXY_TOKEN || "";
const BODY_LIMIT = 100 * 1024;
const TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;

function ipv4Blocked(ip) {
  const [a,b,c] = ip.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
}

function ipv6Blocked(ip) {
  let lower = ip.toLowerCase().split("%")[0];
  if (!net.isIP(lower)) return true;
  if (lower.includes(".")) {
    const at = lower.lastIndexOf(":");
    const tail = lower.slice(at + 1).split(".").map(Number);
    if (tail.length !== 4 || tail.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const high = ((tail[0] << 8) | tail[1]).toString(16);
    const low = ((tail[2] << 8) | tail[3]).toString(16);
    lower = lower.slice(0, at + 1) + high + ":" + low;
  }
  const parts = lower.split("::");
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
  const groups = parts.length === 1 ? left : [...left, ...Array(8-left.length-right.length).fill("0"), ...right];
  if (groups.length !== 8) return true;
  const nums = groups.map(x => parseInt(x || "0", 16));
  const first = nums[0];
  if (nums.every(x => x === 0) || (nums.slice(0,7).every(x=>x===0) && nums[7]===1)) return true;
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return true;
  if (first === 0x2001 && nums[1] === 0x0db8) return true;
  if (nums.slice(0,5).every(x=>x===0) && nums[5]===0xffff) {
    const v4 = [nums[6] >> 8, nums[6] & 255, nums[7] >> 8, nums[7] & 255].join(".");
    return ipv4Blocked(v4);
  }
  return false;
}

function blockedAddress(address) {
  const family = net.isIP(address);
  return family === 4 ? ipv4Blocked(address) : family === 6 ? ipv6Blocked(address) : true;
}

function validateUrl(raw) {
  if (typeof raw !== "string" || raw.length > 4096) throw new Error("Invalid URL.");
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Only credential-free HTTP(S) URLs are allowed.");
  if (url.port && !["80","443"].includes(url.port)) throw new Error("Only ports 80 and 443 are allowed.");
  const host = url.hostname.replace(/^\[|\]$/g,"").replace(/\.$/,"").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host === "metadata.google.internal" || host.endsWith(".metadata.google.internal")) throw new Error("Local and metadata hosts are blocked.");
  if (net.isIP(host) && blockedAddress(host)) throw new Error("Private or reserved IP address is blocked.");
  return url;
}

async function resolvePinned(host) {
  if (net.isIP(host)) return { address: host, family: net.isIP(host) };
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some(r => blockedAddress(r.address))) throw new Error("DNS resolved to a private or reserved address; request blocked.");
  return records[0];
}

function requestOnce(url, pinned, signal) {
  return new Promise((resolve,reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request({
      protocol: url.protocol, hostname: url.hostname.replaceAll("[","").replaceAll("]",""), port: url.port || undefined,
      path: url.pathname + url.search, method: "GET",
      servername: net.isIP(url.hostname.replaceAll("[","").replaceAll("]","")) ? undefined : url.hostname.replaceAll("[","").replaceAll("]",""),
      headers: { accept: "text/html,text/plain,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5", "user-agent": "FroggyAI-WebFetch/1.0" },
      lookup: (_hostname, options, callback) => {
        if (options && options.all) callback(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      },
      signal,
    }, res => resolve(res));
    req.on("error",reject);
    req.end();
  });
}

async function fetchBounded(raw, maxChars) {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(), TIMEOUT_MS);
  let url = validateUrl(raw);
  try {
    for (let hop=0; hop<=MAX_REDIRECTS; hop++) {
      const host = url.hostname.replace(/^\[|\]$/g,"");
      const pinned = await resolvePinned(host);
      const response = await requestOnce(url,pinned,controller.signal);
      if (response.statusCode >= 300 && response.statusCode < 400) {
        const location = response.headers.location;
        response.resume();
        if (!location || hop === MAX_REDIRECTS) throw new Error("Missing or excessive redirect.");
        url = validateUrl(new URL(location,url).toString());
        continue;
      }
      const chunks=[]; let size=0, truncated=false;
      for await (const chunk of response) {
        const room=BODY_LIMIT-size;
        if (chunk.length>room) { if(room>0) chunks.push(chunk.subarray(0,room)); size=BODY_LIMIT; truncated=true; break; }
        chunks.push(chunk); size+=chunk.length;
        if(size>=BODY_LIMIT){truncated=true;break;}
      }
      const body=Buffer.concat(chunks).toString("utf8");
      return { finalUrl:url.toString(), status:response.statusCode || 502,
        contentType:String(response.headers["content-type"] || "").slice(0,200),
        text:body.slice(0,maxChars), truncated:truncated || body.length>maxChars };
    }
    throw new Error("Redirect limit exceeded.");
  } finally { clearTimeout(timer); }
}

function send(res,status,payload) {
  const body=JSON.stringify(payload);
  res.writeHead(status,{"content-type":"application/json; charset=utf-8","content-length":Buffer.byteLength(body),"cache-control":"no-store"});
  res.end(body);
}

let requestSequence = 0;
const server=http.createServer(async(req,res)=>{
  if(req.method==="GET" && req.url==="/healthz"){send(res,200,{ok:true});return;}
  if(req.method!=="POST" || req.url!=="/v1/fetch"){send(res,404,{error:"Not found"});return;}
  if(!TOKEN){console.warn("[web-fetch] rejected: proxy token is not configured");send(res,503,{error:"Proxy authentication is not configured."});return;}
  const supplied=String(req.headers.authorization||"").replace(/^Bearer\\s+/i,"");
  const a=Buffer.from(supplied), b=Buffer.from(TOKEN);
  if(a.length!==b.length || !timingSafeEqual(a,b)){console.warn("[web-fetch] rejected: unauthorized request");send(res,401,{error:"Unauthorized"});return;}
  const requestId = ++requestSequence;
  const startedAt = Date.now();
  let host = "invalid-url";
  try {
    let raw=""; for await(const chunk of req){raw+=chunk;if(raw.length>8192)throw new Error("Request too large.");}
    const data=JSON.parse(raw);
    try { host = new URL(data.url).hostname.toLowerCase(); } catch {}
    console.info(`[web-fetch] #${requestId} start host=${host}`);
    const maxChars=Number(data.max_chars ?? 20000);
    if(!Number.isInteger(maxChars)||maxChars<1||maxChars>50000)throw new Error("max_chars must be between 1 and 50000.");
    const result=await fetchBounded(data.url,maxChars);
    const durationMs = Date.now() - startedAt;
    console.info(`[web-fetch] #${requestId} complete host=${host} upstream_status=${result.status} duration_ms=${durationMs}`);
    send(res,200,{ok:true,result});
  } catch(err) {
    const timeout=err?.name==="AbortError";
    const status=timeout?504:400;
    const durationMs = Date.now() - startedAt;
    console.warn(`[web-fetch] #${requestId} failed host=${host} status=${status} duration_ms=${durationMs} error=${timeout?"timeout":(err.message||"fetch failed").replace(/[\\r\\n]/g," ").slice(0,160)}`);
    send(res,status,{ok:false,error:timeout?"Fetch timed out after 10 seconds.":(err.message||"Fetch failed.")});
  }
});
server.listen(PORT,"0.0.0.0",()=>console.info(`[web-fetch] proxy listening on port ${PORT}`));
