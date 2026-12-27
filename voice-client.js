// Small dependency-free client for any FroggyAI-compatible application.
export class FroggyVoiceClient {
  constructor({ baseUrl, password, fetchImpl = fetch }) {
    if (!baseUrl) throw new Error("baseUrl is required.");
    this.baseUrl = baseUrl.replace(/\\/$/, "");
    this.password = password || "";
    this.fetch = fetchImpl;
  }

  headers(extra = {}) {
    return {
      "X-App-Password": this.password,
      ...extra,
    };
  }

  async speak(text, { language = "en" } = {}) {
    const response = await this.fetch(this.baseUrl + "/api/voice/tts", {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text, language }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Could not generate speech.");
    }
    return response.blob();
  }

  async transcribe(audioBlob) {
    if (!(audioBlob instanceof Blob)) throw new Error("Pass an audio Blob.");
    const response = await this.fetch(this.baseUrl + "/api/voice/transcribe", {
      method: "POST",
      headers: this.headers({
        "Content-Type": audioBlob.type || "application/octet-stream",
      }),
      body: audioBlob,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Could not transcribe audio.");
    return data;
  }
}
