// OAuth 2.1 authorization server for FroggyAI's remote MCP endpoint.
// Supports RFC 8414 metadata, RFC 9728 protected-resource metadata,
// RFC 7591 dynamic client registration, authorization code + PKCE S256.
import { authenticateRequest, ensureAuthSchema, sha256Hex, verifyCsrfOrigin, isGoogleOAuthConfigured, verifyGoogleIdToken, createSession, buildSessionCookie } from "./service.js";

const SCOPES = new Set(["chats:read","chats:write","github:read","github:write"]);
const CODE_TTL = 5 * 60 * 1000;
const ACCESS_TTL = 30 * 24 * 60 * 60 * 1000;
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_STATE_TTL = 10 * 60 * 1000;

const json = (data,status=200,headers={}) => new Response(JSON.stringify(data), {
  status, headers: {"content-type":"application/json; charset=utf-8","cache-control":"no-store",...headers}
});
const random = (n=32) => { const b=new Uint8Array(n); crypto.getRandomValues(b); return Array.from(b,x=>x.toString(16).padStart(2,"0")).join(""); };
const b64url = (bytes) => { let s=""; for(const b of bytes)s+=String.fromCharCode(b); return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,""); };
const parseBody = async (request) => {
  const type=request.headers.get("content-type")||"";
  if(type.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(await request.text()));
  return await request.json().catch(()=>({}));
};
const scopesOf = value => [...new Set(String(value||"").split(/[\s,]+/).filter(s=>SCOPES.has(s)))];
const safeJson = value => JSON.stringify(value).replace(/</g,"\\u003c");

async function schema(db) {
  await ensureAuthSchema(db);
  await db.prepare(`CREATE TABLE IF NOT EXISTS connected_app_grants (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL,
    app_name TEXT NOT NULL, scopes_json TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS mcp_oauth_clients(
    client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS mcp_google_states(
    state TEXT PRIMARY KEY, nonce TEXT NOT NULL, params_json TEXT NOT NULL,
    expires_at TEXT NOT NULL, used_at TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS mcp_oauth_codes(
    code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, scopes_json TEXT NOT NULL,
    resource TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
  )`).run();
}

function issuer(request) { return new URL(request.url).origin; }
function metadata(request) {
  const base=issuer(request), resource=base+"/mcp";
  return {
    issuer:base, authorization_endpoint:base+"/oauth/authorize",
    token_endpoint:base+"/oauth/token", registration_endpoint:base+"/oauth/register",
    revocation_endpoint:base+"/oauth/revoke",
    response_types_supported:["code"], grant_types_supported:["authorization_code"],
    code_challenge_methods_supported:["S256"], token_endpoint_auth_methods_supported:["none"],
    scopes_supported:[...SCOPES], service_documentation:base
  };
}
function authorizePage(params, accountEmail="") {
  const p=safeJson(params);
  const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize Claude · FroggyAI</title>
  <style>body{margin:0;background:#0c1512;color:#eaf3ed;font:16px system-ui;display:grid;min-height:100vh;place-items:center}.card{width:min(520px,calc(100% - 36px));background:#14231c;border:1px solid #385547;border-radius:18px;padding:24px;box-sizing:border-box}h1{margin-top:0}.muted{color:#a8bdaf;font-size:14px}input{box-sizing:border-box;width:100%;padding:12px;margin:7px 0;background:#0d1913;color:white;border:1px solid #385547;border-radius:9px}button{padding:12px 16px;border:0;border-radius:9px;background:#81e5a7;font-weight:700;cursor:pointer;margin:8px 8px 0 0}.secondary{background:#34483c;color:white}.google{display:block;text-align:center;text-decoration:none;padding:12px 16px;border:1px solid #587363;border-radius:9px;color:#eaf3ed;font-weight:700;margin:10px 0}.or{text-align:center;color:#a8bdaf;font-size:13px;margin:12px 0}label{display:block;margin:12px 0}.status{color:#ffb7a9}</style></head><body><main class="card"><h1>Connect Claude to FroggyAI</h1><p class="muted">Sign in to your individual FroggyAI account, then choose exactly what Claude may access.</p>
  <section id="login" style="display:${accountEmail?"none":"block"}"><a class="google" id="googleLogin" href="#">Continue with Google</a><div class="or">or use email</div><form id="loginForm"><input id="email" type="email" autocomplete="username" placeholder="FroggyAI email" required><input id="password" type="password" autocomplete="current-password" placeholder="Password" required><button>Sign in</button></form></section>
  <section id="consent" style="display:${accountEmail?"block":"none"}"><p>Signed in as <strong id="who">${accountEmail.replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))}</strong></p><div id="permissions"></div><button id="allow">Authorize</button><button class="secondary" id="deny">Cancel</button></section><p class="status" id="status" role="status"></p></main>
  <script>
  const p=${p}; const $=s=>document.querySelector(s); const scopes=String(p.scope||"").split(/\\s+/).filter(Boolean);
  const names={"chats:read":"Read your FroggyAI conversations","chats:write":"Create and edit your FroggyAI conversations","github:read":"Read GitHub data available to your FroggyAI connection","github:write":"Perform GitHub actions permitted by your FroggyAI connection"};
  scopes.forEach(s=>{if(!names[s])return;const l=document.createElement("label"),c=document.createElement("input");c.type="checkbox";c.value=s;c.checked=s.endsWith(":read");l.append(c,document.createTextNode(" "+names[s]));$("#permissions").append(l)});
  const googleUrl=new URL("/oauth/google",location.origin); for(const [k,v] of Object.entries(p)) googleUrl.searchParams.set(k,String(v)); $("#googleLogin").href=googleUrl.toString();
  async function post(body){const r=await fetch("/oauth/authorize",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({...p,...body})});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||"Authorization failed.");location.href=d.redirect_uri;}
  $("#loginForm").onsubmit=async e=>{e.preventDefault();$("#status").textContent="Signing in…";try{const r=await fetch("/api/auth/login",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:$("#email").value,password:$("#password").value})});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||"Sign in failed.");$("#login").style.display="none";$("#consent").style.display="block";$("#who").textContent=$("#email").value;$("#status").textContent="Choose permissions and authorize.";}catch(e){$("#status").textContent=e.message}};
  $("#allow").onclick=async()=>{try{const selected=[...$("#permissions").querySelectorAll("input:checked")].map(x=>x.value);if(!selected.length)throw new Error("Select at least one permission.");await post({approved_scopes:selected});}catch(e){$("#status").textContent=e.message}};
  $("#deny").onclick=()=>{const u=new URL(p.redirect_uri);u.searchParams.set("error","access_denied");u.searchParams.set("state",p.state);location.href=u.toString()};
  </script></body></html>`;
  return new Response(html,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer","x-frame-options":"DENY"}});
}

export async function handleMcpOAuthRequest(request,env,url) {
  if(!env.DB) return json({error:"OAuth storage is unavailable."},503);
  await schema(env.DB);
  const path=url.pathname, base=issuer(request);
  if(path==="/.well-known/oauth-protected-resource"||path==="/.well-known/oauth-protected-resource/mcp") return json({
    resource:base+"/mcp", authorization_servers:[base],
    bearer_methods_supported:["header"], scopes_supported:[...SCOPES]
  });
  if(path==="/.well-known/oauth-authorization-server") return json(metadata(request));
  if(path==="/oauth/register" && request.method==="POST") {
    const body=await parseBody(request);
    if(body.token_endpoint_auth_method && body.token_endpoint_auth_method!=="none") return json({error:"Only public OAuth clients using token_endpoint_auth_method=none are supported."},400);
    const redirects=Array.isArray(body.redirect_uris)?[...new Set(body.redirect_uris.filter(x=>typeof x==="string"&&x.length<2048&&(/^https:\/\//i.test(x)||/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(x))))]:[];
    if(!redirects.length||redirects.length>20) return json({error:"At least one valid HTTPS (or loopback) redirect URI is required."},400);
    const clientId="fca_"+random(20);
    const name=String(body.client_name||"MCP client").trim().slice(0,100)||"MCP client";
    await env.DB.prepare("INSERT INTO mcp_oauth_clients(client_id,client_name,redirect_uris_json) VALUES(?,?,?)").bind(clientId,name,JSON.stringify(redirects)).run();
    return json({client_id:clientId,client_name:name,redirect_uris:redirects,grant_types:["authorization_code"],response_types:["code"],token_endpoint_auth_method:"none"},201);
  }
  if(path==="/oauth/google" && request.method==="GET") {
    if(!isGoogleOAuthConfigured(env)) return new Response("Google sign-in is not configured on this server.",{status:503});
    const p=Object.fromEntries(url.searchParams), client=await env.DB.prepare("SELECT * FROM mcp_oauth_clients WHERE client_id=?").bind(String(p.client_id||"")).first();
    const requested=scopesOf(p.scope);
    if(!client||!JSON.parse(client.redirect_uris_json).includes(p.redirect_uri)||p.response_type!=="code"||!p.state||p.state.length>512||!requested.length||p.code_challenge_method!=="S256"||!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)||p.resource!==base+"/mcp") return json({error:"Invalid OAuth authorization request."},400);
    const state=random(24), nonce=random(24), expires=new Date(Date.now()+GOOGLE_STATE_TTL).toISOString();
    await env.DB.prepare("INSERT INTO mcp_google_states(state,nonce,params_json,expires_at) VALUES(?,?,?,?)").bind(state,nonce,JSON.stringify({...p,scope:requested.join(" ")}),expires).run();
    const redirectUri=base+"/oauth/google/callback", authUrl=new URL(GOOGLE_AUTH_URL);
    authUrl.searchParams.set("client_id",String(env.GOOGLE_CLIENT_ID)); authUrl.searchParams.set("redirect_uri",redirectUri);
    authUrl.searchParams.set("response_type","code"); authUrl.searchParams.set("scope","openid email profile");
    authUrl.searchParams.set("state",state); authUrl.searchParams.set("nonce",nonce); authUrl.searchParams.set("prompt","select_account");
    return Response.redirect(authUrl.toString(),302);
  }
  if(path==="/oauth/google/callback" && request.method==="GET") {
    const state=String(url.searchParams.get("state")||""), row=await env.DB.prepare("SELECT * FROM mcp_google_states WHERE state=?").bind(state).first();
    if(!row||row.used_at||Date.parse(row.expires_at)<=Date.now()) return new Response("Google sign-in expired. Return to Claude and try again.",{status:400});
    await env.DB.prepare("UPDATE mcp_google_states SET used_at=CURRENT_TIMESTAMP WHERE state=? AND used_at IS NULL").bind(state).run();
    if(url.searchParams.has("error")) return new Response("Google sign-in was cancelled. Return to Claude and try again.",{status:400});
    const code=url.searchParams.get("code"); if(!code) return new Response("Missing Google authorization code.",{status:400});
    const tokenResp=await fetch(GOOGLE_TOKEN_URL,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json"},body:new URLSearchParams({code,client_id:String(env.GOOGLE_CLIENT_ID),client_secret:String(env.GOOGLE_CLIENT_SECRET),redirect_uri:base+"/oauth/google/callback",grant_type:"authorization_code"}).toString()});
    const tokenData=await tokenResp.json().catch(()=>({})); if(!tokenResp.ok||!tokenData.id_token) return new Response("Could not complete Google sign-in.",{status:401});
    let profile; try { profile=await verifyGoogleIdToken(tokenData.id_token,env,{expectedNonce:row.nonce}); } catch(e) { return new Response("Google identity verification failed.",{status:401}); }
    let user=await env.DB.prepare("SELECT u.* FROM oauth_accounts a JOIN users u ON u.id=a.user_id WHERE a.provider='google' AND a.provider_account_id=? LIMIT 1").bind(profile.sub).first();
    if(!user) {
      user=await env.DB.prepare("SELECT * FROM users WHERE email=? LIMIT 1").bind(profile.email).first();
      if(!user) {
        const id="usr_"+random(16); await env.DB.prepare("INSERT INTO users(id,email,display_name,avatar_url,email_verified,status) VALUES(?,?,?,?,1,'active')").bind(id,profile.email,profile.name||profile.email.split("@")[0],profile.picture).run();
        user=await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(id).first();
      } else if(!user.email_verified) {
        await env.DB.prepare("UPDATE users SET email_verified=1,password_hash=NULL,avatar_url=COALESCE(NULLIF(avatar_url,''),?),updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(profile.picture,user.id).run();
        await env.DB.prepare("UPDATE user_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=? AND revoked_at IS NULL").bind(user.id).run();
        user=await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first();
      }
      await env.DB.prepare("INSERT INTO oauth_accounts(user_id,provider,provider_account_id,email) VALUES(?,'google',?,?) ON CONFLICT(provider,provider_account_id) DO NOTHING").bind(user.id,profile.sub,profile.email).run();
    }
    if(!user||user.status!=="active") return new Response("This FroggyAI account is disabled.",{status:403});
    const session=await createSession(env.DB,user.id,"google",request), cookie=buildSessionCookie(session.token,30*24*60*60,request);
    const p=JSON.parse(row.params_json), target=new URL("/oauth/authorize",base);
    for(const [k,v] of Object.entries(p)) target.searchParams.set(k,String(v));
    return new Response(null,{status:302,headers:{Location:target.toString(),"Set-Cookie":cookie,"Cache-Control":"no-store"}});
  }
  if(path==="/oauth/authorize" && request.method==="GET") {
    const p=Object.fromEntries(url.searchParams);
    const client=await env.DB.prepare("SELECT * FROM mcp_oauth_clients WHERE client_id=?").bind(String(p.client_id||"")).first();
    const requested=scopesOf(p.scope);
    if(!client||!JSON.parse(client.redirect_uris_json).includes(p.redirect_uri)||p.response_type!=="code"||!p.state||p.state.length>512||!requested.length||p.code_challenge_method!=="S256"||!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)||p.resource!==base+"/mcp") return json({error:"Invalid OAuth authorization request."},400);
    const auth=await authenticateRequest(request,env);
    return authorizePage({...p,scope:requested.join(" ")},auth.ok&&auth.mode==="user"?String(auth.user.email||""):"");
  }
  if(path==="/oauth/authorize" && request.method==="POST") {
    const auth=await authenticateRequest(request,env);
    if(!auth.ok) return json({error:"Sign in to FroggyAI before approving this connection."},401);
    if(auth.mode!=="user") return json({error:"A personal FroggyAI account is required."},403);
    const csrf=verifyCsrfOrigin(request,env); if(!csrf.ok) return csrf.response;
    const p=await parseBody(request);
    const client=await env.DB.prepare("SELECT * FROM mcp_oauth_clients WHERE client_id=?").bind(String(p.client_id||"")).first();
    const redirects=client?JSON.parse(client.redirect_uris_json):[];
    const requested=scopesOf(p.scope), approved=scopesOf(p.approved_scopes);
    if(!client||!redirects.includes(p.redirect_uri)||p.response_type!=="code"||!p.state||p.resource!==base+"/mcp"||p.code_challenge_method!=="S256"||!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)||!approved.length||approved.some(s=>!requested.includes(s))) return json({error:"Invalid or incomplete authorization request."},400);
    const code=random(32), expires=new Date(Date.now()+CODE_TTL).toISOString();
    await env.DB.prepare("INSERT INTO mcp_oauth_codes(code_hash,client_id,user_id,redirect_uri,code_challenge,scopes_json,resource,expires_at) VALUES(?,?,?,?,?,?,?,?)")
      .bind(await sha256Hex(code),client.client_id,auth.user.id,p.redirect_uri,p.code_challenge,JSON.stringify(approved),p.resource,expires).run();
    const redirect=new URL(p.redirect_uri);redirect.searchParams.set("code",code);redirect.searchParams.set("state",p.state);
    return json({redirect_uri:redirect.toString()});
  }
  if(path==="/oauth/token" && request.method==="POST") {
    const p=await parseBody(request), grant=String(p.grant_type||"");
    if(grant!=="authorization_code") return json({error:"unsupported_grant_type"},400);
    const row=await env.DB.prepare("SELECT * FROM mcp_oauth_codes WHERE code_hash=? AND client_id=?").bind(await sha256Hex(String(p.code||"")),String(p.client_id||"")).first();
    if(!row||row.used_at||Date.parse(row.expires_at)<=Date.now()||row.redirect_uri!==p.redirect_uri||row.resource!==p.resource) return json({error:"invalid_grant"},400);
    if(typeof p.code_verifier!=="string"||p.code_verifier.length<43||p.code_verifier.length>128||!/^[A-Za-z0-9._~-]+$/.test(p.code_verifier)) return json({error:"invalid_grant"},400);
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(p.code_verifier)));
    if(b64url(digest)!==row.code_challenge) return json({error:"invalid_grant"},400);
    const claimed=await env.DB.prepare("UPDATE mcp_oauth_codes SET used_at=CURRENT_TIMESTAMP WHERE code_hash=? AND used_at IS NULL").bind(await sha256Hex(p.code)).run();
    if(!claimed?.meta?.changes) return json({error:"invalid_grant"},400);
    const client=await env.DB.prepare("SELECT client_name FROM mcp_oauth_clients WHERE client_id=?").bind(row.client_id).first();
    const access=random(32), expiry=new Date(Date.now()+ACCESS_TTL).toISOString(), grantId="mcp_"+random(16);
    await env.DB.prepare("INSERT INTO connected_app_grants(id,user_id,client_id,app_name,scopes_json,token_hash,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(grantId,row.user_id,row.client_id,client?.client_name||"MCP client",row.scopes_json,await sha256Hex(access),expiry).run();
    return json({access_token:access,token_type:"Bearer",expires_in:Math.floor(ACCESS_TTL/1000),scope:JSON.parse(row.scopes_json).join(" ")});
  }
  if(path==="/oauth/revoke" && request.method==="POST") {
    const p=await parseBody(request), hash=await sha256Hex(String(p.token||""));
    await env.DB.prepare("UPDATE connected_app_grants SET revoked_at=CURRENT_TIMESTAMP WHERE token_hash=? AND revoked_at IS NULL").bind(hash).run();
    return new Response(null,{status:200,headers:{"cache-control":"no-store"}});
  }
  return json({error:"OAuth endpoint not found."},404);
}
