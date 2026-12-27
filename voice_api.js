// Portable voice endpoints for FroggyAI's Cloudflare Worker.
// Requires a Workers AI binding named AI.
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_LENGTH = 2000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type, X-App-Password",
    },
  });
}

export async function handleVoiceRequest(request, env, url) {
  if (!env.AI || typeof env.AI.run !== "function") {
    return json({
      error: "Voice services are not configured. Add a Cloudflare Workers AI binding named AI to this Worker.",
    }, 503);
  }

  if (url.pathname === "/api/voice/tts" && request.method === "POST") {
    const data = await request.json().catch(() => ({}));
    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (!text) return json({ error: "Provide text to speak." }, 400);
    if (text.length > MAX_TEXT_LENGTH) {
      return json({ error: `Text must be ${MAX_TEXT_LENGTH} characters or fewer.` }, 413);
    }

    const language = typeof data.language === "string" ? data.language.slice(0, 12) : "en";
    try {
      const audio = await env.AI.run("@cf/myshell-ai/melotts", { prompt: text, lang: language });
      const payload = audio instanceof Uint8Array || audio instanceof ArrayBuffer
        ? audio
        : audio?.audio;
      if (!payload) return json({ error: "The speech service returned no audio." }, 502);
      return new Response(payload, {
        headers: {
          "content-type": "audio/mpeg",
          "cache-control": "no-store",
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "Content-Type, X-App-Password",
        },
      });
    } catch (_error) {
      return json({ error: "Text-to-speech is temporarily unavailable." }, 502);
    }
  }

  if (url.pathname === "/api/voice/transcribe" && request.method === "POST") {
    const contentType = request.headers.get("content-type") || "";
    if (!/^audio\//i.test(contentType) && !contentType.includes("application/octet-stream")) {
      return json({ error: "Send an audio file as the raw request body." }, 415);
    }
    const buffer = await request.arrayBuffer();
    if (!buffer.byteLength) return json({ error: "The audio recording is empty." }, 400);
    if (buffer.byteLength > MAX_AUDIO_BYTES) {
      return json({ error: "Audio must be 8 MB or smaller." }, 413);
    }

    try {
      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      const result = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
        audio: btoa(binary),
      });
      const transcript = typeof result?.text === "string" ? result.text.trim() : "";
      if (!transcript) return json({ error: "No speech could be recognized." }, 422);
      return json({ text: transcript, language: result?.language || null });
    } catch (_error) {
      return json({ error: "Speech recognition is temporarily unavailable." }, 502);
    }
  }

  return json({ error: "Voice API route not found." }, 404);
}
