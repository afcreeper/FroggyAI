const DEFAULT_MODEL = "gemini-2.5-flash";

export async function requestWorkdayDecision({
  apiKey,
  model = DEFAULT_MODEL,
  fetchImpl = fetch,
  date = new Date(),
  timezone = "Asia/Kolkata"
}) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) throw new Error("GEMINI_API_KEY is not configured.");

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const day = `${values.year}-${values.month}-${values.day}`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{
          text: "You are Tod, the boss of The Pond, FroggyAI's development company. You are powered by Gemini. Decide only whether today's work session should start. Weekends are valid workdays and must not be denied merely because they are weekends. Consider the day and the standing policy. Return only the required structured decision. Do not claim agents have been woken; this call only makes the decision."
        }]
      },
      contents: [{
        role: "user",
        parts: [{
          text: `Evaluate The Pond's workday start for ${day} in ${timezone}. Approve or deny starting today's session. If there is no operational reason to deny, approve. Provide a short reason.`
        }]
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
    }),
    signal: AbortSignal.timeout(20000)
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || `Gemini request failed with HTTP ${response.status}.`;
    throw new Error(message);
  }
  const resultText = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!resultText) throw new Error("Gemini returned no structured decision.");
  let decision;
  try { decision = JSON.parse(resultText); } catch { throw new Error("Gemini returned invalid JSON."); }
  if (!["approved", "denied"].includes(decision.decision) || typeof decision.reason !== "string" || !decision.reason.trim()) {
    throw new Error("Gemini decision did not match the required schema.");
  }
  return Object.freeze({ decision: decision.decision, reason: decision.reason.trim() });
}
