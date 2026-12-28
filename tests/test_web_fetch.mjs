import test from "node:test";
import assert from "node:assert/strict";
import { validatePublicHttpUrl, invokeWebFetchTool } from "../plugins/web_fetch/index.js";

test("accepts public HTTP(S) hostnames",()=>{
  assert.equal(validatePublicHttpUrl("https://example.com").hostname,"example.com");
});
test("rejects unsafe schemes, credentials, ports and local names",()=>{
  for(const url of ["file:///etc/passwd","ftp://example.com","https://u:p@example.com","http://localhost","http://x.local","http://metadata.google.internal","https://example.com:8443"])
    assert.throws(()=>validatePublicHttpUrl(url),undefined,url);
});
test("fails closed when secure proxy configuration is missing",async()=>{
  const r=await invokeWebFetchTool({}, {toolName:"web_fetch",params:{url:"https://example.com"}});
  assert.equal(r.ok,false);assert.equal(r.status,503);
});
test("rejects invalid max_chars before proxy call",async()=>{
  const r=await invokeWebFetchTool({WEB_FETCH_PROXY_URL:"https://proxy.example",WEB_FETCH_PROXY_TOKEN:"x"},{toolName:"web_fetch",params:{url:"https://example.com",max_chars:0}});
  assert.equal(r.ok,false);assert.equal(r.status,400);
});
