import test from "node:test";
import assert from "node:assert/strict";
import { executeGeminiAgentTask } from "../src/gemini-agent-executor.js";

function geminiResponse(parts) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ candidates: [{ content: { role: "model", parts } }] })
  };
}

test("runs a real model tool-call cycle through the trusted repository adapter", async () => {
  const requests = [];
  const toolCalls = [];
  let count = 0;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    count += 1;
    if (count === 1) {
      return geminiResponse([{
        functionCall: { name: "repository_read", args: { path: "README.md" } }
      }]);
    }
    return geminiResponse([{ text: "Reviewed README.md. No changes were needed." }]);
  };
  const repositoryAdapter = {
    execute: async (request) => {
      toolCalls.push(request);
      return { ok: true, result: "Project README contents" };
    }
  };
  const auditEvents = [];
  const result = await executeGeminiAgentTask({
    apiKey: "test-key",
    agentId: "M1",
    task: { id: "task-1", title: "Review project overview" },
    repositoryAdapter,
    fetchImpl,
    audit: async (event) => auditEvents.push(event)
  });

  assert.equal(result.summary, "Reviewed README.md. No changes were needed.");
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].agentId, "M1");
  assert.equal(toolCalls[0].tool, "repository.read");
  assert.equal(requests[0].tools[0].functionDeclarations.some((tool) => tool.name === "repository_propose_patch"), false);
  assert.equal(auditEvents.some((event) => event.event === "agent_tool_call"), true);
  assert.equal(auditEvents.some((event) => event.event === "agent_message"), true);
});

test("rejects a model tool call outside the agent's role permissions", async () => {
  const fetchImpl = async () => geminiResponse([{
    functionCall: {
      name: "repository_propose_patch",
      args: { path: "README.md", content: "not permitted" }
    }
  }]);
  let called = false;
  await assert.rejects(executeGeminiAgentTask({
    apiKey: "test-key",
    agentId: "M1",
    task: { title: "Review only" },
    repositoryAdapter: { execute: async () => { called = true; return { ok: true }; } },
    fetchImpl
  }), /outside this agent's permissions/);
  assert.equal(called, false);
});

test("does not call Gemini when the credential is missing", async () => {
  let called = false;
  await assert.rejects(executeGeminiAgentTask({
    apiKey: "",
    agentId: "J1",
    task: { title: "Inspect source" },
    repositoryAdapter: { execute: async () => ({ ok: true }) },
    fetchImpl: async () => { called = true; }
  }), /GEMINI_API_KEY/);
  assert.equal(called, false);
});

test("bounds the number of model tool-call rounds", async () => {
  const fetchImpl = async () => geminiResponse([{
    functionCall: { name: "repository_list", args: { path: "src" } }
  }]);
  await assert.rejects(executeGeminiAgentTask({
    apiKey: "test-key",
    agentId: "M1",
    task: { title: "Inspect source" },
    repositoryAdapter: { execute: async () => ({ ok: true, result: "[]" }) },
    fetchImpl,
    maxToolRounds: 1
  }), /maximum tool-call rounds/);
});


test("does not allow model arguments to override the agent identity or tool name", async () => {
  let captured;
  const fetchImpl = async () => geminiResponse([{
    functionCall: {
      name: "repository_read",
      args: { path: "README.md", agentId: "S2", tool: "repository.propose_patch" }
    }
  }]);
  await assert.rejects(executeGeminiAgentTask({
    apiKey: "test-key",
    agentId: "M1",
    task: { title: "Read the README" },
    repositoryAdapter: {
      execute: async (request) => {
        captured = request;
        return { ok: true, result: "read" };
      }
    },
    fetchImpl,
    maxToolRounds: 1
  }), /maximum tool-call rounds/);
  assert.equal(captured.agentId, "M1");
  assert.equal(captured.tool, "repository.read");
  assert.deepEqual(Object.keys(captured).sort(), ["agentId", "path", "taskId", "tool"]);
});
