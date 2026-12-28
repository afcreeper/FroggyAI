import { corsHeaders } from "./auth/service.js";
// Portable voice endpoints for FroggyAI's Cloudflare Worker.
// Requires a Workers AI binding named AI.
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_LENGTH = 2000;

function json(data, status = 200, request = null, env = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders(request, env),
    },
  });
}

export async function handleVoiceRequest(request, env, url) {
  const respond = (data, status = 200) => json(data, status, request, env);
  if (!env.AI || typeof env.AI.run !== "function") {
    return respond({
      error: "Voice services are not configured. Add a Cloudflare Workers AI binding named AI to this Worker.",
    }, 503);
  }

  if (url.pathname === "/api/voice/tts" && request.method === "POST") {
    const data = await request.json().catch(() => ({}));
    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (!text) return respond({ error: "Provide text to speak." }, 400);
    if (text.length > MAX_TEXT_LENGTH) {
      return respond({ error: `Text must be ${MAX_TEXT_LENGTH} characters or fewer.` }, 413);
    }

    const language = typeof data.language === "string" ? data.language.slice(0, 12) : "en";
    try {
      const audio = await env.AI.run("@cf/myshell-ai/melotts", { prompt: text, lang: language });
      const payload = audio instanceof Uint8Array || audio instanceof ArrayBuffer
        ? audio
        : audio?.audio;
      if (!payload) return respond({ error: "The speech service returned no audio." }, 502);
      return new Response(payload, {
        headers: {
          "content-type": "audio/mpeg",
          "cache-control": "no-store",
          ...corsHeaders(request, env),
        },
      });
    } catch (_error) {
      return respond({ error: "Text-to-speech is temporarily unavailable." }, 502);
    }
  }

  if (url.pathname === "/api/voice/transcribe" && request.method === "POST") {
    const contentType = request.headers.get("content-type") || "";
    if (!/^audio\//i.test(contentType) && !contentType.includes("application/octet-stream")) {
      return respond({ error: "Send an audio file as the raw request body." }, 415);
    }
    const buffer = await request.arrayBuffer();
    if (!buffer.byteLength) return respond({ error: "The audio recording is empty." }, 400);
    if (buffer.byteLength > MAX_AUDIO_BYTES) {
      return respond({ error: "Audio must be 8 MB or smaller." }, 413);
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
      if (!transcript) return respond({ error: "No speech could be recognized." }, 422);
      return respond({ text: transcript, language: result?.language || null });
    } catch (_error) {
      return respond({ error: "Speech recognition is temporarily unavailable." }, 502);
    }
  }

  return respond({ error: "Voice API route not found." }, 404);
}
