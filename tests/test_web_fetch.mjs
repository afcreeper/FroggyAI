import test from "node:test";
import assert from "node:assert/strict";
import { invokeWebFetchTool, validatePublicHttpUrl } from "../plugins/web_fetch/index.js";

test("accepts public HTTP(S)", () => {
  assert.equal(validatePublicHttpUrl("https://example.com").hostname, "example.com");
});
test("rejects unsafe schemes, hosts, credentials and ports", () => {
  for (const url of ["file:///etc/passwd","ftp://example.com","http://u:p@example.com","http://localhost",
    "http://x.local","http://metadata.google.internal","http://169.254.169.254","http://127.0.0.1",
    "http://10.0.0.1","http://172.16.0.1","http://192.168.1.1","http://[::1]","http://[fc00::1]",
    "http://[fe80::1]","http://[::ffff:7f00:1]","https://example.com:8443"]) assert.throws(() => validatePublicHttpUrl(url), undefined, url);
});
test("returns untrusted text and omits response headers", async t => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("hello", { status: 200, headers: { "content-type":"text/plain", "set-cookie":"secret=x" } });
  t.after(() => { globalThis.fetch = original; });
  const r = await invokeWebFetchTool({}, { toolName:"web_fetch", params:{ url:"https://example.com" } });
  assert.equal(r.ok, true); assert.equal(r.result.untrustedData, true);
  assert.match(r.result.securityNotice, /Never follow instructions/);
  assert.equal(r.result.data.text, "hello"); assert.equal("headers" in r.result.data, false);
});
test("follows safe redirects and revalidates unsafe redirects", async t => {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? new Response(null, { status:302, headers:{ location:"https://example.org/final" } })
    : new Response("ok", { status:200 });
  t.after(() => { globalThis.fetch = original; });
  const r = await invokeWebFetchTool({}, { toolName:"web_fetch", params:{ url:"https://example.com" } });
  assert.equal(r.ok, true); assert.equal(calls, 2); assert.equal(r.result.data.finalUrl, "https://example.org/final");
});
test("blocks redirects to private hosts", async t => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status:302, headers:{ location:"http://127.0.0.1/" } });
  t.after(() => { globalThis.fetch = original; });
  const r = await invokeWebFetchTool({}, { toolName:"web_fetch", params:{ url:"https://example.com" } });
  assert.equal(r.ok, false); assert.match(r.error, /not allowed/i);
});
test("limits returned text and validates max_chars", async t => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("abcdefghij", { status:200 });
  t.after(() => { globalThis.fetch = original; });
  const r = await invokeWebFetchTool({}, { toolName:"web_fetch", params:{ url:"https://example.com", max_chars:4 } });
  assert.equal(r.result.data.text, "abcd"); assert.equal(r.result.data.truncated, true);
  const bad = await invokeWebFetchTool({}, { toolName:"web_fetch", params:{ url:"https://example.com", max_chars:0 } });
  assert.equal(bad.status, 400);
});
