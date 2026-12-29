import test from "node:test";
import assert from "node:assert/strict";
import { requestShutdownDecision } from "../src/gemini-boss.js";

function geminiResponse(value) {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }]
  }), { status: 200, headers: { "content-type": "application/json" } });
}

test("Tod shutdown review uses continue/end decisions and includes durable timing", async () => {
  let requestBody;
  const result = await requestShutdownDecision({
    apiKey: "test-key",
    workdayId: "2026-12-29",
    workday: { workday_id: "2026-12-29", started_at: "2026-12-29T08:00:00.000Z" },
    now: new Date("2026-12-29T14:00:00.000Z"),
    timing: { elapsedMs: 6 * 60 * 60 * 1000, minimumReached: true, targetReached: true },
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return geminiResponse({ decision: "continue", reason: "Implementation work remains." });
    }
  });

  assert.deepEqual(result, { decision: "continue", reason: "Implementation work remains." });
  assert.equal(requestBody.generationConfig.responseMimeType, "application/json");
  assert.deepEqual(
    requestBody.generationConfig.responseSchema.properties.decision.enum,
    ["continue", "end"]
  );
  const prompt = requestBody.contents[0].parts[0].text;
  assert.match(prompt, /Elapsed hours: 6\.00/);
  assert.match(prompt, /Five-hour review target reached: yes/);
});

test("Tod cannot end a session before the two-hour minimum", async () => {
  const result = await requestShutdownDecision({
    apiKey: "test-key",
    workday: { started_at: "2026-12-29T12:00:00.000Z" },
    now: new Date("2026-12-29T13:00:00.000Z"),
    timing: { elapsedMs: 60 * 60 * 1000, minimumReached: false, targetReached: false },
    fetchImpl: async () => geminiResponse({ decision: "end", reason: "Done." })
  });
  assert.deepEqual(result, {
    decision: "continue",
    reason: "The two-hour minimum session duration has not been reached."
  });
});

test("Tod shutdown provider rejects invalid structured decisions", async () => {
  await assert.rejects(() => requestShutdownDecision({
    apiKey: "test-key",
    workday: { started_at: "2026-12-29T08:00:00.000Z" },
    now: new Date("2026-12-29T14:00:00.000Z"),
    timing: { elapsedMs: 6 * 60 * 60 * 1000, minimumReached: true, targetReached: true },
    fetchImpl: async () => geminiResponse({ decision: "approved", reason: "wrong schema" })
  }), /did not match the required schema/);
});
