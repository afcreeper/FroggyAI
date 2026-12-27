import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import worker from "../worker.js";

function createMockDB() {
  return {
    prepare() {
      return {
        bind() {
          return this;
        },
        async first() {
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { meta: { changes: 1 } };
        },
      };
    },
  };
}

function createEnv(overrides = {}) {
  const aiCalls = [];
  const env = {
    APP_PASSWORD: "test-password",
    CHAT_BACKEND: "gemma",
    DB: createMockDB(),
    AI: {
      async run(model, input) {
        aiCalls.push({ model, input });
        return {
          choices: [{ message: { content: "Echo answer: " + input.messages[input.messages.length - 1].content } }],
        };
      },
    },
    ...overrides,
  };
  return { env, aiCalls };
}

function chatRequest(messages, extra = {}) {
  return new Request("https://froggyai.test/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-App-Password": "test-password",
    },
    body: JSON.stringify({ messages, autoSaveMemories: false, ...extra }),
  });
}

test("normal non-empty user message reaches Gemma 4 26B A4B intact and returns reply", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(chatRequest([{ role: "user", content: "Explain recursion simply." }]), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.model, "Gemma 4 26B A4B");
  assert.match(data.reply, /Explain recursion simply\./);
  assert.equal(aiCalls.length, 1);
  assert.equal(aiCalls[0].model, "@cf/google/gemma-4-26b-a4b-it");
  assert.equal(aiCalls[0].input.max_completion_tokens, 1024);
  assert.equal(aiCalls[0].input.max_tokens, undefined);
  assert.equal(aiCalls[0].input.chat_template_kwargs.enable_thinking, false);
  const sentMessages = aiCalls[0].input.messages;
  assert.equal(sentMessages[0].role, "system");
  assert.equal(sentMessages[sentMessages.length - 1].role, "user");
  assert.equal(sentMessages[sentMessages.length - 1].content, "Explain recursion simply.");
});

test("actually empty, whitespace-only, and zero-width-only latest user messages return 400 without calling AI", async () => {
  for (const badContent of ["", "   \n\t  ", "\u200B\u200C\uFEFF", "\u2060"]) {
    const { env, aiCalls } = createEnv();
    const res = await worker.fetch(chatRequest([{ role: "user", content: badContent }]), env);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badContent)}`);
    assert.equal(aiCalls.length, 0);
  }
});

test("trailing empty user message after earlier valid user message returns 400 (never re-answers old message)", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(
    chatRequest([
      { role: "user", content: "Earlier question" },
      { role: "user", content: "   \u200B  " },
    ]),
    env
  );
  assert.equal(res.status, 400);
  assert.equal(aiCalls.length, 0);
});

test("consecutive same-role user messages are merged cleanly and leading assistant turn is dropped", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(
    chatRequest([
      { role: "assistant", content: "Orphan assistant turn" },
      { role: "user", content: "First part" },
      { role: "user", content: "Second part" },
    ]),
    env
  );
  assert.equal(res.status, 200);
  const nonSystem = aiCalls[0].input.messages.filter((m) => m.role !== "system");
  assert.deepEqual(nonSystem, [{ role: "user", content: "First part\n\nSecond part" }]);
});

test("OpenAI-style multipart text array content is preserved and forwarded", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(
    chatRequest([
      { role: "user", content: [{ type: "text", text: "What is HTTP 404?" }] },
    ]),
    env
  );
  assert.equal(res.status, 200);
  const last = aiCalls[0].input.messages[aiCalls[0].input.messages.length - 1];
  assert.equal(last.content, "What is HTTP 404?");
});

test("/think command enables Gemma thinking mode and strips command prefix", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(
    chatRequest([{ role: "user", content: "/think Explain binary search" }]),
    env
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.thinkingMode, true);
  assert.equal(aiCalls[0].input.max_completion_tokens, 4096);
  assert.equal(aiCalls[0].input.chat_template_kwargs.enable_thinking, true);
  assert.equal(aiCalls[0].input.messages.at(-1).content, "Explain binary search");
});

test("bare /think command returns 400 without calling AI", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(chatRequest([{ role: "user", content: "/think   " }]), env);
  assert.equal(res.status, 400);
  assert.equal(aiCalls.length, 0);
});

test("hallucinated empty-message reply from Gemma 4 triggers single flattened Gemma retry (no FCT/DeepSeek calls)", async () => {
  const emptyRefusal =
    "It looks like your message was empty!\n\nHow can I help you today? I can assist with:\n- Programming\n- General Knowledge";
  const aiCalls = [];
  const { env } = createEnv({
    AI: {
      async run(model, input) {
        aiCalls.push({ model, input });
        if (aiCalls.length === 1) {
          return { choices: [{ message: { content: emptyRefusal } }] };
        }
        return { choices: [{ message: { content: "A Python list is mutable while a tuple is immutable." } }] };
      },
    },
  });
  const res = await worker.fetch(
    chatRequest([{ role: "user", content: "Compare lists and tuples in Python." }]),
    env
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.reply, "A Python list is mutable while a tuple is immutable.");
  assert.equal(aiCalls.length, 2);
  assert.equal(aiCalls[1].model, "@cf/google/gemma-4-26b-a4b-it");
  assert.equal(aiCalls[1].input.messages.length, 1);
  assert.equal(aiCalls[1].input.messages[0].role, "user");
  assert.match(aiCalls[1].input.messages[0].content, /Compare lists and tuples in Python\./);
});

test("persistent hallucinated empty-message reply returns 502 instead of bogus empty-message text", async () => {
  const emptyRefusal = "It looks like your message was empty!";
  const { env } = createEnv({
    AI: {
      async run() {
        return { choices: [{ message: { content: emptyRefusal } }] };
      },
    },
  });
  const res = await worker.fetch(
    chatRequest([{ role: "user", content: "What is SQLite?" }]),
    env
  );
  assert.equal(res.status, 502);
  const data = await res.json();
  assert.match(data.error, /misread the non-empty prompt/i);
});

test("normal technical question containing 'are you using' does not trigger FCT identity false positive", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(
    chatRequest([{ role: "user", content: "are you ready to help me debug python?" }]),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(aiCalls.length, 1);
});

test("search endpoint never calls AI/FCT/DeepSeek inference", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        query: {
          search: [{ title: "Python", snippet: "Python is a programming language." }],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  try {
    const { env, aiCalls } = createEnv({
      CHAT_BACKEND: "fct",
      FCT_API_URL: "https://fct.example",
      DEEPSEEK_INFERENCE_URL: "https://deepseek.example",
    });
    const req = new Request("https://froggyai.test/api/search?q=python", {
      method: "GET",
      headers: { "X-App-Password": "test-password" },
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(aiCalls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("PAGE inline script has valid syntax, pops failed user message, guards concurrency, and allows file-only submit", () => {
  const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf8");
  const m = src.match(/^const PAGE = (.*);$/m);
  assert.ok(m, "PAGE constant must exist");
  const page = JSON.parse(m[1]);
  const scriptMatch = page.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "PAGE inline script must exist");
  new Function(scriptMatch[1]);
  assert.match(scriptMatch[1], /if\(userPushed\)\{history\.pop\(\);/);
  assert.match(scriptMatch[1], /if\(isSending\)return;/);
  assert.doesNotMatch(page, /<textarea id="prompt"[^>]*\brequired\b/);
});

test("flattened retry preserves system instructions, prior turns, and attachments without duplicating latest user message", async () => {
  const aiCalls = [];
  const { env } = createEnv({
    AI: {
      async run(model, input) {
        aiCalls.push({ model, input });
        if (aiCalls.length === 1) {
          return { choices: [{ message: { content: "It looks like your message was empty!" } }] };
        }
        return { choices: [{ message: { content: "Summary: the note mentions FroggyAI search." } }] };
      },
    },
  });
  const latest = "Summarize this file.\n\n--- Attached file contents ---\n\n[Attached file: notes.txt]\nFroggyAI uses RRF search.";
  const res = await worker.fetch(
    chatRequest([
      { role: "user", content: "Hi, earlier question" },
      { role: "assistant", content: "Earlier answer" },
      { role: "user", content: latest },
    ]),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(aiCalls.length, 2);
  const flat = aiCalls[1].input.messages[0].content;
  assert.match(flat, /You are FroggyAI/);
  assert.match(flat, /Conversation so far:\nUser: Hi, earlier question\n\nAssistant: Earlier answer/);
  assert.match(flat, /\[Attached file: notes\.txt\]\nFroggyAI uses RRF search\./);
  // Latest user message must appear exactly once (not duplicated in priorTurns and Latest user message)
  assert.equal(flat.split("FroggyAI uses RRF search.").length - 1, 1);
});

test("merging huge consecutive user turns preserves the latest user question in full", async () => {
  const { env, aiCalls } = createEnv();
  const hugePrev = "A".repeat(29000);
  const latest = "Please answer ONLY this latest question about Python.";
  const res = await worker.fetch(
    chatRequest([
      { role: "user", content: hugePrev },
      { role: "user", content: latest },
    ]),
    env
  );
  assert.equal(res.status, 200);
  const sent = aiCalls[0].input.messages.at(-1).content;
  assert.ok(sent.endsWith(latest), "latest user question must not be truncated");
  assert.ok(sent.length <= 30000);
});

test("/think command on latest consecutive user turn is still detected before merge", async () => {
  const { env, aiCalls } = createEnv();
  const res = await worker.fetch(
    chatRequest([
      { role: "user", content: "Earlier unanswered prompt" },
      { role: "user", content: "/think Explain YaRN scaling" },
    ]),
    env
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.thinkingMode, true);
  assert.equal(aiCalls[0].input.max_completion_tokens, 4096);
  assert.equal(aiCalls[0].input.chat_template_kwargs.enable_thinking, true);
  assert.equal(aiCalls[0].input.messages.at(-1).content, "Earlier unanswered prompt\n\nExplain YaRN scaling");
});

test("long conversation (>16 turns) windows cleanly and starts with a user turn", async () => {
  const { env, aiCalls } = createEnv();
  const history = [];
  for (let i = 1; i <= 10; i++) {
    history.push({ role: "user", content: `Question ${i}` });
    history.push({ role: "assistant", content: `Answer ${i}` });
  }
  history.push({ role: "user", content: "Final question 11" });
  const res = await worker.fetch(chatRequest(history), env);
  assert.equal(res.status, 200);
  const nonSystem = aiCalls[0].input.messages.filter((m) => m.role !== "system");
  assert.equal(nonSystem[0].role, "user");
  assert.equal(nonSystem.at(-1).content, "Final question 11");
  assert.ok(nonSystem.length <= 16);
});

test("explicit user question about an empty message bug is not falsely rejected", async () => {
  const aiCalls = [];
  const { env } = createEnv({
    AI: {
      async run(model, input) {
        aiCalls.push({ model, input });
        return {
          choices: [{ message: { content: 'If the model says "It looks like your message was empty!", check message normalization.' } }],
        };
      },
    },
  });
  const res = await worker.fetch(
    chatRequest([{ role: "user", content: 'Why did the bot say "your message was empty"?' }]),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(aiCalls.length, 1);
});

test("concurrent /api/chat requests do not mix or drop user messages", async () => {
  const { env } = createEnv({
    AI: {
      async run(_model, input) {
        const last = input.messages.at(-1).content;
        await new Promise((r) => setTimeout(r, last.includes("slow") ? 30 : 5));
        return { choices: [{ message: { content: `reply:${last}` } }] };
      },
    },
  });
  const [r1, r2] = await Promise.all([
    worker.fetch(chatRequest([{ role: "user", content: "slow request A" }]), env),
    worker.fetch(chatRequest([{ role: "user", content: "fast request B" }]), env),
  ]);
  const [d1, d2] = await Promise.all([r1.json(), r2.json()]);
  assert.equal(d1.reply, "reply:slow request A");
  assert.equal(d2.reply, "reply:fast request B");
});

test("SEARCH: two-pass grounding works on Gemma and returns cited sources", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        query: { search: [{ title: "SQLite", snippet: "SQLite is a C-language library implementing a SQL database." }] },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  try {
    const aiCalls = [];
    const { env } = createEnv({
      AI: {
        async run(model, input) {
          aiCalls.push({ model, input });
          if (aiCalls.length === 1) return { choices: [{ message: { content: "SEARCH: SQLite overview" } }] };
          return { choices: [{ message: { content: "SQLite is a lightweight SQL database library [1]." } }] };
        },
      },
    });
    const res = await worker.fetch(chatRequest([{ role: "user", content: "Look up SQLite overview" }]), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.reply, "SQLite is a lightweight SQL database library [1].");
    assert.equal(data.sources.length, 1);
    assert.equal(aiCalls.length, 2);
    assert.match(aiCalls[1].input.messages[0].content, /\[Source 1\] SQLite/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
