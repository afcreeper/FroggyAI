"""Inference API for a trained FCT 1.4 checkpoint.

Run from the repository root:
  FCT14_CHECKPOINT=model/experiments/fct-1.4/fct-1.4-instruct.pt \
  FCT14_TOKENIZER=model/experiments/fct-1.4/tokenizer.json \
  FCT14_API_TOKEN=... \
  uvicorn model.versions.fct_1_4.serve:app --host 0.0.0.0 --port 8001

For deployments where the hyphenated directory cannot be imported as a package,
run this file directly with:
  PYTHONPATH=model/versions/fct-1.4 uvicorn serve:app --host 0.0.0.0 --port 8001
"""
from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Literal

import torch
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]
import sys
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from model import FCT14
from tokenizer import load_tokenizer, verify_tokenizer_matches_checkpoint

CHECKPOINT = Path(os.getenv("FCT14_CHECKPOINT", str(REPO_ROOT / "model/experiments/fct-1.4/fct-1.4-instruct.pt")))
TOKENIZER_PATH = Path(os.getenv("FCT14_TOKENIZER", str(REPO_ROOT / "model/experiments/fct-1.4/tokenizer.json")))
API_TOKEN = os.getenv("FCT14_API_TOKEN", "")
DEVICE_NAME = os.getenv("FCT14_DEVICE", "auto")
MAX_NEW_TOKENS = max(1, min(512, int(os.getenv("FCT14_MAX_NEW_TOKENS", "192"))))
MODEL: FCT14 | None = None
TOKENIZER = None
DEVICE: torch.device | None = None
SPECIAL: dict[str, int] = {}
MODEL_VERSION = "1.4-experimental"
LOCK = threading.Lock()

app = FastAPI(title="FCT 1.4 Inference", version=MODEL_VERSION)


class Message(BaseModel):
    role: Literal["system", "user", "assistant"]
    content: str = Field(max_length=8000)


class GenerateRequest(BaseModel):
    messages: list[Message] = Field(min_length=1, max_length=16)
    max_new_tokens: int = Field(default=192, ge=1, le=512)
    temperature: float = Field(default=0.8, gt=0, le=2)
    top_k: int = Field(default=40, ge=0, le=256)


def choose_device() -> torch.device:
    if DEVICE_NAME == "auto":
        if torch.cuda.is_available():
            return torch.device("cuda")
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return torch.device("mps")
        return torch.device("cpu")
    device = torch.device(DEVICE_NAME)
    if device.type == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("FCT14_DEVICE=cuda but CUDA is unavailable.")
    if device.type == "mps" and not (hasattr(torch.backends, "mps") and torch.backends.mps.is_available()):
        raise RuntimeError("FCT14_DEVICE=mps but MPS is unavailable.")
    return device


@app.on_event("startup")
def load_model() -> None:
    global MODEL, TOKENIZER, DEVICE, SPECIAL, MODEL_VERSION
    if not API_TOKEN:
        raise RuntimeError("FCT14_API_TOKEN must be configured.")
    if not CHECKPOINT.is_file():
        raise RuntimeError(f"FCT 1.4 checkpoint not found: {CHECKPOINT}")
    if not TOKENIZER_PATH.is_file():
        raise RuntimeError(f"FCT 1.4 tokenizer not found: {TOKENIZER_PATH}")
    DEVICE = choose_device()
    checkpoint = torch.load(CHECKPOINT, map_location=DEVICE, weights_only=True)
    if checkpoint.get("architecture") != FCT14.architecture:
        raise RuntimeError("Checkpoint architecture is not compatible with FCT 1.4.")
    config = checkpoint.get("model_config")
    if not isinstance(config, dict):
        raise RuntimeError("Checkpoint is missing model_config.")
    TOKENIZER = load_tokenizer(str(TOKENIZER_PATH))
    SPECIAL = verify_tokenizer_matches_checkpoint(
        TOKENIZER, TOKENIZER_PATH, checkpoint, warn_fn=lambda message: print(message)
    )
    MODEL = FCT14(**config).to(DEVICE)
    MODEL.load_state_dict(checkpoint["model_state"], strict=True)
    MODEL.eval()
    MODEL_VERSION = str(checkpoint.get("model_version", MODEL_VERSION))


def require_token(authorization: str | None) -> None:
    if not API_TOKEN or authorization != f"Bearer {API_TOKEN}":
        raise HTTPException(status_code=401, detail="Invalid FCT 1.4 API token.")


@app.get("/health")
def health() -> dict:
    return {
        "ok": MODEL is not None and TOKENIZER is not None,
        "model": "FCT 1.4",
        "model_version": MODEL_VERSION,
        "checkpoint_loaded": MODEL is not None,
        "tokenizer_loaded": TOKENIZER is not None,
        "device": str(DEVICE) if DEVICE is not None else None,
        "context_length": MODEL.config["block_size"] if MODEL is not None else None,
    }


@app.post("/generate")
def generate(request: GenerateRequest, authorization: str | None = Header(default=None)) -> dict:
    require_token(authorization)
    if MODEL is None or TOKENIZER is None or DEVICE is None:
        raise HTTPException(status_code=503, detail="FCT 1.4 checkpoint is not loaded.")

    system_text = "\n\n".join(m.content.strip() for m in request.messages if m.role == "system" and m.content.strip())
    tokens = [SPECIAL["<|bos|>"]]
    first_user = True
    for message in request.messages:
        if message.role == "system":
            continue
        role_id = SPECIAL["<|user|>"] if message.role == "user" else SPECIAL["<|assistant|>"]
        content = message.content
        if message.role == "user" and first_user and system_text:
            content = "System instructions:\n" + system_text + "\n\n" + content
            first_user = False
        elif message.role == "user":
            first_user = False
        tokens.append(role_id)
        tokens.extend(TOKENIZER.encode(content, add_special_tokens=False).ids)
        if message.role == "assistant":
            tokens.append(SPECIAL["<|eos|>"])
    tokens.append(SPECIAL["<|assistant|>"])
    block_size = MODEL.config["block_size"]
    if len(tokens) > block_size:
        # Keep the most recent context window while preserving a leading user/assistant marker.
        tokens = tokens[-block_size:]
    max_tokens = min(request.max_new_tokens, MAX_NEW_TOKENS)
    generated: list[int] = []
    stop_ids = {SPECIAL["<|eos|>"], SPECIAL["<|user|>"], SPECIAL["<|assistant|>"], SPECIAL["<|pad|>"]}
    with LOCK, torch.inference_mode():
        for _ in range(max_tokens):
            input_ids = torch.tensor([tokens[-block_size:]], dtype=torch.long, device=DEVICE)
            logits, _ = MODEL(input_ids)
            scores = logits[:, -1, :] / request.temperature
            if request.top_k:
                k = min(request.top_k, scores.size(-1))
                threshold = torch.topk(scores, k).values[:, -1, None]
                scores = scores.masked_fill(scores < threshold, float("-inf"))
            next_id = int(torch.multinomial(torch.softmax(scores, dim=-1), 1).item())
            if next_id in stop_ids:
                break
            tokens.append(next_id)
            generated.append(next_id)
    reply = TOKENIZER.decode(generated, skip_special_tokens=True).strip()
    if not reply:
        raise HTTPException(status_code=502, detail="FCT 1.4 generated an empty response.")
    return {"reply": reply, "model": "FCT 1.4", "model_version": MODEL_VERSION}
