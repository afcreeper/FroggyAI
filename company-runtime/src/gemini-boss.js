const DEFAULT_MODEL = "gemini-2.5-flash";

async function callGemini({ apiKey, model = DEFAULT_MODEL, contents, systemText, fetchImpl = fetch, generationConfig }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("GEMINI_API_KEY is not configured.");
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents,
      ...(generationConfig ? { generationConfig } : {})
    }),
    signal: AbortSignal.timeout(20000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || `Gemini request failed with HTTP ${response.status}.`;
    throw new Error(message);
  }
  const text = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!text) throw new Error("Gemini returned an empty response.");
  return text;
}

export async function requestTodReply({
  apiKey,
  model = DEFAULT_MODEL,
  message,
  history = [],
  fetchImpl = fetch
}) {
  const prompt = typeof message === "string" ? message.trim() : "";
  if (!prompt) throw new Error("A non-empty message is required.");
  if (prompt.length > 2000) throw new Error("Message is too long; the limit is 2000 characters.");
  if (!Array.isArray(history) || history.length > 10) throw new Error("Conversation history must contain at most 10 messages.");
  const contents = [];
  for (const item of history) {
    if (!item || !["user", "model"].includes(item.role) || typeof item.text !== "string" || !item.text.trim() || item.text.length > 2000) {
      throw new Error("Conversation history contains an invalid message.");
    }
    contents.push({ role: item.role, parts: [{ text: item.text.trim() }] });
  }
  contents.push({ role: "user", parts: [{ text: prompt }] });
  return callGemini({
    apiKey,
    model,
    contents,
    fetchImpl,
    systemText: "You are Tod, the Gemini-powered boss of The Pond, FroggyAI's development company. This is a test conversation, not an active work session. Be clear, helpful, and concise. You may explain The Pond's planned roles and architecture, but do not claim that agents are active, that work has started, or that any tools or repository changes have been performed. If asked to start work, explain that this test chat cannot activate agents."
  });
}

export async function requestWorkdayDecision({
  apiKey,
  model = DEFAULT_MODEL,
  fetchImpl = fetch,
  date = new Date(),
  timezone = "Asia/Kolkata"
}) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const day = `${values.year}-${values.month}-${values.day}`;
  const resultText = await callGemini({
    apiKey,
    model,
    fetchImpl,
    systemText: "You are Tod, the boss of The Pond, FroggyAI's development company. You are powered by Gemini. Decide only whether today's work session should start. Weekends are valid workdays and must not be denied merely because they are weekends. Consider the day and the standing policy. Return only the required structured decision. Do not claim agents have been woken; this call only makes the decision.",
    contents: [{
      role: "user",
      parts: [{ text: `Evaluate The Pond's workday start for ${day} in ${timezone}. Approve or deny starting today's session. If there is no operational reason to deny, approve. Provide a short reason.` }]
    }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          decision: { type: "STRING", enum: ["approved", "denied"] },
          reason: { type: "STRING" }
        },
        required: ["decision", "reason"],
        propertyOrdering: ["decision", "reason"]
      }
    }
  });
  let decision;
  try { decision = JSON.parse(resultText); } catch { throw new Error("Gemini returned invalid JSON."); }
  if (!["approved", "denied"].includes(decision.decision) || typeof decision.reason !== "string" || !decision.reason.trim()) {
    throw new Error("Gemini decision did not match the required schema.");
  }
  return Object.freeze({ decision: decision.decision, reason: decision.reason.trim() });
}
