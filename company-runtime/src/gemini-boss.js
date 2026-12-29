const DEFAULT_MODEL = "gemini-2.5-flash";

export async function requestWorkdayDecision({
  apiKey,
  model = DEFAULT_MODEL,
  fetchImpl = fetch,
  date = new Date(),
  timezone = "Asia/Kolkata"
}) {
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured.");
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long"
  }).format(date);

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{
          text: "You are Gemini, the workday decision-maker for FroggyAI Company. Decide only whether today's work session should start. Weekends are valid workdays and must not be denied merely because they are weekends. Consider the day and the standing policy. Return only the required structured decision. Do not claim agents have been woken; this call only makes the decision."
        }]
      },
      contents: [{
        role: "user",
        parts: [{
          text: `Evaluate the Company workday start for ${day} in ${timezone}. Approve or deny starting today's session. If there is no operational reason to deny, approve. Provide a short reason.`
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
    })
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || `Gemini request failed with HTTP ${response.status}.`;
    throw new Error(message);
  }
  const text = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!text) throw new Error("Gemini returned no structured decision.");
  let decision;
  try { decision = JSON.parse(text); } catch { throw new Error("Gemini returned invalid JSON."); }
  if (!["approved", "denied"].includes(decision.decision) || typeof decision.reason !== "string" || !decision.reason.trim()) {
    throw new Error("Gemini decision did not match the required schema.");
  }
  return Object.freeze({ decision: decision.decision, reason: decision.reason.trim() });
}
