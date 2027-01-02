# FroggyAI 🐸

FroggyAI is a web-based AI chat and coding assistant.

## Live website

The Cloudflare Worker deployment is intended to be available at:

https://froggyai.pages.dev

## Cloudflare architecture

- **Cloudflare Pages** hosts the website frontend at https://froggyai.pages.dev.
- **Cloudflare Workers** runs the chat and memory API behind the Pages Function proxy.
- **FCT** is the intended chat model. The Worker calls the separately hosted FCT inference service through `FCT_API_URL` and `FCT_API_TOKEN`; it no longer falls back to Llama or Workers AI.
- **D1** stores saved memories in the `memories` table.
- **APP_PASSWORD** is a Worker secret that protects chat and memory endpoints.

The D1 database is named `froggyai-memory`. The database is created in the APAC region.

## First-time setup

The site remains locked until an owner sets the `APP_PASSWORD` Worker secret:

1. Open Cloudflare Dashboard.
2. Go to **Workers & Pages** and select **froggyai**.
3. Open **Settings → Variables and Secrets**.
4. Add a secret named `APP_PASSWORD` with a strong private password.
5. Save and reload the website.

Do not put the password in GitHub or share it publicly.

## Features

- General chat and programming help
- Per-message `/think` command to enable Gemma Thinking Mode from any API client (also available via the website checkbox)
- Saved memories stored persistently in D1
- Memories are included in future AI prompts
- Add, view, and delete memories
- Password-protected chat and memory APIs
- Guest accounts with isolated chat memory and a 30-day session
- File upload UI (file analysis is temporarily disabled until FCT supports a sufficiently long context window)

Only notes explicitly saved in the Memory Store are persisted. Chat transcripts are not automatically saved.

## Local Python prototype

The original Flask prototype remains in `app.py`. To run it locally, install dependencies from `requirements.txt`, copy `.env.example` to `.env`, configure a compatible AI provider, and run `python app.py`.

## Web Search connector

FroggyAI exposes authenticated web search through `GET /api/search?q=...` and a portable JavaScript client in `web-search-client.js`. Choose the built-in keyless provider or configure a custom Search API with your own endpoint and credentials. Search retrieval runs separately from FCT/DeepSeek inference. See [docs/web-search.md](docs/web-search.md) for provider setup and response mapping.

## Model Context Protocol (MCP)

FroggyAI exposes a remote Streamable HTTP MCP server at `/mcp`. The first version provides public service status and stateless chat tools; it does not expose private memories or account data. See [docs/mcp.md](docs/mcp.md) for connection instructions, rate limits, and the OAuth security roadmap.

### Custom MCP connections

The Plugin Manager can connect multiple third-party Streamable HTTP MCP servers. Add a server name and public HTTPS endpoint; FroggyAI discovers its tools and makes enabled tools available to the chat tool router. Custom servers are marked unofficial and are used at the workspace owner's risk. Tool output is treated as untrusted data.

Optional bearer credentials are encrypted at rest with AES-GCM. Before saving a credential, generate a 32-byte key (for example, `openssl rand -base64 32`) and add it as the Cloudflare Worker secret `MCP_ENCRYPTION_KEY`. Keep this key private and back it up securely; changing it makes previously stored credentials unreadable. OAuth-based MCP authorization and custom per-tool approval policies are not included in this first version.

## REST bridge API

A small REST/OpenAPI adapter is available in the Worker alongside the existing MCP endpoint. It exposes public service status, stateless chat, and public-webpage screenshots at `/api/bridge/status`, `/api/bridge/chat`, and `/api/bridge/screenshot`; it does not duplicate MCP or expose private account tools. The OpenAPI 3.1 document is served at `/api/bridge/openapi.json`. See [docs/bridge-api.md](docs/bridge-api.md) for requests, responses, limits, and security notes.

## Portable voice API

FroggyAI includes reusable text-to-speech and speech-to-text endpoints in `voice_api.js`, plus a dependency-free JavaScript client in `voice-client.js`. These APIs can be called by web, mobile, desktop, or other clients; they are not tied to the FroggyAI website UI. See [docs/voice-api.md](docs/voice-api.md) for Cloudflare Workers AI setup, authentication, endpoints, and examples. A Workers AI binding named `AI` is required for voice processing.

## Costs and privacy

Workers AI usage may incur charges depending on the Cloudflare plan and current pricing. Review Cloudflare's Workers AI pricing before regular use.

The deployed app is designed as a single-owner personal tool with one shared password. It is not yet a multi-user product with separate accounts or per-user memory isolation.

## FCT: Qwen foundation

FCT uses **Qwen2.5-0.5B-Instruct** as its language-model foundation. FCT is
the product/model identity and inference integration; Qwen supplies the
pretrained Transformer weights and native tokenizer. The inference service
defaults to the Qwen backend and preserves the existing authenticated
`POST /generate` API. The former scratch-built byte-level Transformer is
available only as an explicit legacy backend for old checkpoints.

Model files are not stored in Git. From the repository root, run
`python -m pip install -U huggingface_hub` followed by
`python scripts/download_qwen.py` to download and verify the complete
official `Qwen/Qwen2.5-0.5B-Instruct` repository into `model/qwen-0.5b/`.
See [model/QWEN_FOUNDATION.md](model/QWEN_FOUNDATION.md) for setup, offline
transfer, backend settings, and current fine-tuning limits.
The existing `train_chat.py` is a legacy scratch-model trainer and must not be
used to fine-tune Qwen.

## FroggyImage: training an original image model

The `image_model/` folder contains a small text-conditioned diffusion-model
prototype with a compact U-Net, byte-level prompt embedding, and training and
generation scripts. It starts from random weights and does not use a
pretrained image model or image-generation API.

See [image_model/README.md](image_model/README.md) for dataset preparation,
training, and generation instructions. This is an experimental 64x64
prototype, not a trained general-purpose image generator and not connected
to the live website. Training requires suitable compute outside a standard
Cloudflare Worker; deployment and website integration are future steps.

## FCT self-improvement (planned)

FCT's proposed supervised development hierarchy and approval workflow are documented in [docs/self-improvement-architecture.md](docs/self-improvement-architecture.md). This is a design plan only; the agents and DeepSeek API reviewer are not implemented yet.
