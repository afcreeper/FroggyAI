# FroggyAI Voice API

Portable voice services for web, mobile, desktop, and other clients. The API lives in the FroggyAI Worker; clients do not need to use the FroggyAI website UI.

## Cloudflare setup

Add a Cloudflare Workers AI binding named `AI` to the Worker running `worker.js`. The implementation uses:

- `@cf/myshell-ai/melotts` for text-to-speech (MeloTTS expects `prompt` and `lang` inputs).
- `@cf/openai/whisper-large-v3-turbo` for speech recognition.

Keep the existing `APP_PASSWORD` Worker secret configured. Voice endpoints use the same `X-App-Password` header as the other private FroggyAI APIs. Never put this password in a public client app; use a trusted app backend to protect it.

## Endpoints

### Text-to-speech

`POST /api/voice/tts`

Headers: `Content-Type: application/json`, `X-App-Password: YOUR_APP_PASSWORD`

Body:

```json
{ "text": "Hello from FroggyAI.", "language": "en" }
```

Returns audio as an `audio/mpeg` response.

### Speech-to-text

`POST /api/voice/transcribe`

Headers: `Content-Type: audio/webm` (or another audio MIME type), `X-App-Password: YOUR_APP_PASSWORD`

Send the audio bytes as the raw request body. Returns:

```json
{ "text": "Recognized words", "language": "english" }
```

Audio uploads are limited to 8 MB. TTS input is limited to 2,000 characters.

## Reusable JavaScript client

Import `voice-client.js` into a web, desktop, or JavaScript-based mobile client:

```js
import { FroggyVoiceClient } from "./voice-client.js";

const voice = new FroggyVoiceClient({
  baseUrl: "https://YOUR-FROGGYAI-WORKER.example",
  password: "YOUR_APP_PASSWORD"
});

const audio = await voice.speak("Hello from FroggyAI.");
const audioUrl = URL.createObjectURL(audio);
// Play audioUrl with your platform's audio player.

const transcript = await voice.transcribe(recordedAudioBlob);
console.log(transcript.text);
```

For native mobile or other languages, call the two HTTP endpoints directly. The website is only one possible client.

## Privacy

Audio is sent to the configured Cloudflare Workers AI service for processing. Do not send recordings containing private or sensitive information unless you understand and accept that processing. The API does not store recordings or transcripts.
