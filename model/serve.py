"""Small HTTP inference service for a locally trained FCT checkpoint.

Run from the repository root with:
    PYTHONPATH=model FCT_CHECKPOINT=model/checkpoints/fct-chat.pt uvicorn serve:app --host 0.0.0.0 --port 8000
"""
from __future__ import annotations

import base64
import io
import os
import threading
import sys
from pathlib import Path
from typing import Literal

import torch
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.append(str(REPO_ROOT))

try:
    from .qwen_backend import QwenFCT
except ImportError:
    from qwen_backend import QwenFCT

from search_engine import (  # noqa: E402
    CustomSearchEngine,
    extract_search_command,
    format_search_context,
    should_search_web,
)

try:
    from .froggy_model import FCT, FCT_VERSION, model_from_checkpoint
    from .response_guard import fallback_response, is_readable_response, load_response_examples
    from .knowledge import load_knowledge, retrieve_answer
    from .prompt_format import build_inference_prompt
except ImportError:
    from froggy_model import FCT, FCT_VERSION, model_from_checkpoint
    from response_guard import fallback_response, is_readable_response, load_response_examples
    from knowledge import load_knowledge, retrieve_answer
    from prompt_format import build_inference_prompt

BACKEND = os.getenv("FCT_BACKEND", "qwen").strip().lower()
QWEN_MODEL_PATH = Path(os.getenv("FCT_QWEN_MODEL_PATH", "model/qwen-0.5b"))
CHECKPOINT = Path(os.getenv("FCT_CHECKPOINT", "model/checkpoints/fct-chat.pt"))
API_TOKEN = os.getenv("FCT_API_TOKEN", "")
DEVICE_NAME = os.getenv("FCT_DEVICE", "auto")
CPU_THREADS = max(1, int(os.getenv("FCT_CPU_THREADS", "1")))
CPU_QUANTIZATION = os.getenv("FCT_CPU_QUANTIZATION", "0").strip().lower() in {"1", "true", "yes"}
MODEL: FCT | QwenFCT | None = None
MODEL_VERSION: str | None = None
DEVICE: torch.device | None = None
MODEL_LOCK = threading.Lock()
RESPONSE_EXAMPLES: list[tuple[str, str]] = []
KNOWLEDGE_FILE = Path(os.getenv("FCT_KNOWLEDGE_FILE", "model/knowledge.json"))
KNOWLEDGE_ENTRIES: list[dict] = []
SEARCH_ENGINE = CustomSearchEngine(
    db_path=os.getenv("FROGGY_SEARCH_DB", str(REPO_ROOT / "instance" / "search_index.db")),
    auto_index=os.getenv("FROGGY_SEARCH_AUTO_INDEX", "0").strip().lower() in {"1", "true", "yes"},
)

app = FastAPI(title="FCT Inference", version=FCT_VERSION)


class Message(BaseModel):
    role: Literal["user", "assistant", "system"]
    content: str = Field(max_length=8000)


class GenerateRequest(BaseModel):
    messages: list[Message] = Field(min_length=1, max_length=16)
    max_new_tokens: int = Field(default=48, ge=1, le=192)
    temperature: float = Field(default=0.8, gt=0, le=2)
    top_k: int = Field(default=40, ge=0, le=256)
    web_search: bool | Literal["auto"] = False
    max_sources: int = Field(default=3, ge=1, le=5)


def choose_device() -> torch.device:
    if DEVICE_NAME == "auto":
        if torch.cuda.is_available():
            return torch.device("cuda")
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return torch.device("mps")
        return torch.device("cpu")
    device = torch.device(DEVICE_NAME)
    if device.type == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("FCT_DEVICE=cuda but CUDA is unavailable.")
    return device


def load_checkpoint(path: Path, device: torch.device) -> dict:
    """Load a binary checkpoint or a Base64-encoded checkpoint secret file."""
    if path.suffix == ".b64":
        encoded = path.read_text(encoding="ascii").strip()
        checkpoint_bytes = base64.b64decode(encoded, validate=True)
        return torch.load(io.BytesIO(checkpoint_bytes), map_location=device, weights_only=True)
    return torch.load(path, map_location=device, weights_only=True)


@app.on_event("startup")
def load_model() -> None:
    global MODEL, MODEL_VERSION, DEVICE, RESPONSE_EXAMPLES, KNOWLEDGE_ENTRIES
    RESPONSE_EXAMPLES = load_response_examples(Path(__file__).resolve().parent / "data" / "conversations.jsonl")
    knowledge_path = KNOWLEDGE_FILE
    if not knowledge_path.is_absolute():
        knowledge_path = Path(__file__).resolve().parent.parent / knowledge_path
    KNOWLEDGE_ENTRIES = load_knowledge(knowledge_path)
    DEVICE = choose_device()
    if DEVICE.type == "cpu":
        torch.set_num_threads(CPU_THREADS)
    if BACKEND == "qwen":
        if not QWEN_MODEL_PATH.is_dir():
            return
        MODEL = QwenFCT.from_pretrained(QWEN_MODEL_PATH, DEVICE)
        MODEL_VERSION = "Qwen2.5-0.5B-Instruct"
    elif BACKEND == "legacy":
        if not CHECKPOINT.is_file():
            return
        checkpoint = load_checkpoint(CHECKPOINT, DEVICE)
        MODEL = model_from_checkpoint(checkpoint).to(DEVICE)
        MODEL.load_state_dict(checkpoint["model_state"])
        if DEVICE.type == "cpu" and CPU_QUANTIZATION:
            MODEL = torch.ao.quantization.quantize_dynamic(
                MODEL, {torch.nn.Linear}, dtype=torch.qint8
            )
        MODEL_VERSION = checkpoint.get("model_version", "0.x-legacy-checkpoint")
        MODEL.eval()
    else:
        raise RuntimeError("FCT_BACKEND must be qwen or legacy.")


@app.get("/health")
def health() -> dict:
    return {
        "ok": MODEL is not None,
        "model": "FCT",
        "backend": BACKEND,
        "model_version": MODEL_VERSION or FCT_VERSION,
        "release_version": FCT_VERSION,
        "checkpoint_loaded": MODEL is not None,
        "knowledge_entries": len(KNOWLEDGE_ENTRIES),
        "knowledge_file": str(KNOWLEDGE_FILE),
        "checkpoint_path": str(CHECKPOINT) if BACKEND == "legacy" else None,
        "qwen_model_path": str(QWEN_MODEL_PATH) if BACKEND == "qwen" else None,
        "device": str(DEVICE) if DEVICE is not None else None,
        "cpu_threads": CPU_THREADS if DEVICE is not None and DEVICE.type == "cpu" else None,
        "cpu_dynamic_quantization": bool(CPU_QUANTIZATION and DEVICE is not None and DEVICE.type == "cpu"),
        "search_enabled": True,
        "search_providers": list(SEARCH_ENGINE.providers),
        "search_index": SEARCH_ENGINE.index.stats(),
    }


@app.get("/search")
def search(
    q: str,
    limit: int = 5,
    enrich: bool = False,
    authorization: str | None = Header(default=None),
) -> dict:
    if not API_TOKEN:
        raise HTTPException(status_code=503, detail="FCT_API_TOKEN is not configured on the inference service.")
    if authorization != f"Bearer {API_TOKEN}":
        raise HTTPException(status_code=401, detail="Invalid FCT API token.")
    response = SEARCH_ENGINE.search(q, limit=max(1, min(10, limit)), enrich=enrich)
    if response.restricted:
        raise HTTPException(status_code=400, detail="Query matched safety restrictions.")
    return response.to_dict()


@app.post("/generate")
def generate(
    request: GenerateRequest,
    authorization: str | None = Header(default=None),
) -> dict:
    if not API_TOKEN:
        raise HTTPException(status_code=503, detail="FCT_API_TOKEN is not configured on the inference service.")
    if authorization != f"Bearer {API_TOKEN}":
        raise HTTPException(status_code=401, detail="Invalid FCT API token.")
    # Curated knowledge can answer known questions even if the model checkpoint
    # is temporarily unavailable. Only high-overlap matches are returned.
    latest_user = next(
        (message.content.strip() for message in reversed(request.messages)
         if message.role == "user"),
        "",
    )
    if not latest_user:
        raise HTTPException(status_code=400, detail="At least one user message is required.")
    knowledge_match = retrieve_answer(latest_user, KNOWLEDGE_ENTRIES)
    if knowledge_match:
        return {
            "reply": knowledge_match["answer"],
            "model": "FCT",
            "model_version": MODEL_VERSION or "knowledge-retrieval",
            "knowledge_used": True,
            "knowledge_source": knowledge_match["title"],
            "sources": [],
        }
    if MODEL is None or DEVICE is None:
        raise HTTPException(
            status_code=503,
            detail="FCT model is not loaded. Check FCT_BACKEND and the configured Qwen model directory or legacy checkpoint.",
        )

    use_search = (
        request.web_search is True
        or (request.web_search == "auto" and should_search_web(latest_user))
    )
    sources: list[dict] = []
    messages_for_model = list(request.messages)
    if use_search:
        search_resp = SEARCH_ENGINE.search(latest_user, limit=request.max_sources)
        if search_resp.results:
            sources = [r.to_source_dict() for r in search_resp.results]
            search_ctx = format_search_context(search_resp.results, max_chars=260, compact=True)
            messages_for_model.insert(0, Message(role="system", content=search_ctx))

    def _run_model(msgs: list[Message]) -> str:
        with MODEL_LOCK:
            if BACKEND == "qwen":
                return MODEL.generate_chat(
                    [{"role": item.role, "content": item.content} for item in msgs],
                    max_new_tokens=request.max_new_tokens,
                    temperature=request.temperature,
                    top_k=request.top_k,
                )
            prompt_bytes = build_inference_prompt(msgs, MODEL.block_size)
            input_ids = torch.tensor([list(prompt_bytes)], dtype=torch.long, device=DEVICE)
            output = MODEL.generate(
                input_ids, max_new_tokens=request.max_new_tokens,
                temperature=request.temperature, top_k=request.top_k,
            )
            generated_bytes = bytes(output[0, input_ids.shape[1]:].tolist())
            text = generated_bytes.decode("utf-8", errors="replace")
            for stop in ("\\nUser:", "\\nFCT:"):
                if stop in text:
                    text = text.split(stop, 1)[0]
            return text.strip()

    try:
        reply = _run_model(messages_for_model)
        if not sources:
            search_query = extract_search_command(reply)
            if search_query:
                search_resp = SEARCH_ENGINE.search(search_query, limit=request.max_sources)
                if search_resp.results:
                    sources = [r.to_source_dict() for r in search_resp.results]
                    search_ctx = format_search_context(search_resp.results, max_chars=260, compact=True)
                    reply = _run_model([Message(role="system", content=search_ctx)] + list(request.messages))
        if not is_readable_response(reply):
            if sources:
                reply = f"From web search [1]: {sources[0]['description']}"
            else:
                reply = fallback_response(latest_user, RESPONSE_EXAMPLES)
        return {
            "reply": reply,
            "model": "FCT",
            "model_version": MODEL_VERSION or "unknown",
            "sources": sources,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail=f"FCT inference failed: {type(exc).__name__}.",
        ) from exc
