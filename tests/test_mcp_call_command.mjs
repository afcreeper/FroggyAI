import test from "node:test";
import assert from "node:assert/strict";
import { parseMcpCallRequest } from "../worker.js";

test("parses the documented github_list_files console command", () => {
  assert.deepEqual(
    parseMcpCallRequest('mcp_call: github_list_files(owner="afcreeper", repo="FroggyAI")'),
    { toolName: "github_list_files", params: { repo: "afcreeper/FroggyAI" } }
  );
});

test("parses path, ref, single-quoted strings, and scalar values", () => {
  assert.deepEqual(
    parseMcpCallRequest("mcp_call: github_list_files(owner='afcreeper', repo='FroggyAI', path='web/assets', ref='main')"),
    { toolName: "github_list_files", params: { repo: "afcreeper/FroggyAI", path: "web/assets", ref: "main" } }
  );
  assert.deepEqual(
    parseMcpCallRequest("mcp_call: example_tool(enabled=true, count=3, note=null)"),
    { toolName: "example_tool", params: { enabled: true, count: 3, note: null } }
  );
});

test("rejects expressions, duplicate arguments, and malformed calls", () => {
  assert.deepEqual(parseMcpCallRequest("mcp_call: example_tool(value=process.exit())"), { invalid: true });
  assert.deepEqual(parseMcpCallRequest("mcp_call: example_tool(value='a', value='b')"), { invalid: true });
  assert.deepEqual(parseMcpCallRequest("mcp_call: example_tool(value='unfinished)"), { invalid: true });
  assert.equal(parseMcpCallRequest("ordinary chat text"), null);
});
