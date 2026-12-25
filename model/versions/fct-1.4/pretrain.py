"""Reproducible next-token pretraining for FCT 1.4.

The tokenizer is fitted on the training split only. Validation and test text
remain held out from tokenizer training and gradient updates.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import math
import os
import random
import tempfile
import time
from pathlib import Path

import torch

from data_prep import check_split_overlap, scan_for_secrets, split_documents
from model import FCT14
from tokenizer import (
    TOKENIZER_FORMAT,
    load_tokenizer,
    tokenizer_fingerprint,
    train_tokenizer,
    validate_tokenizer,
)

MODEL_VERSION = "1.4.2"


def args_parser():
    p = argparse.ArgumentParser(description="Pretrain an FCT 1.4 candidate.")
    p.add_argument("--data", required=True, help="UTF-8 corpus you own or are licensed to use")
    p.add_argument("--out", default="model/experiments/fct-1.4")
    p.add_argument("--tokenizer", default=None, help="Existing compatible tokenizer JSON")
    p.add_argument("--vocab-size", type=int, default=16000)
    p.add_argument("--min-frequency", type=int, default=2, help="BPE min merge frequency")
    p.add_argument("--block-size", type=int, default=1024)
    p.add_argument("--dim", type=int, default=256)
    p.add_argument("--layers", type=int, default=6)
    p.add_argument("--heads", type=int, default=8)
    p.add_argument("--kv-heads", type=int, default=2)
    p.add_argument("--hidden-dim", type=int, default=768)
    p.add_argument("--dropout", type=float, default=0.0)
    p.add_argument("--steps", type=int, default=10000)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--gradient-accumulation", type=int, default=1)
    p.add_argument("--learning-rate", type=float, default=3e-4)
    p.add_argument("--weight-decay", type=float, default=0.1)
    p.add_argument("--max-grad-norm", type=float, default=1.0)
    p.add_argument("--warmup-steps", type=int, default=200)
    p.add_argument("--min-learning-rate-ratio", type=float, default=0.1)
    p.add_argument("--eval-interval", type=int, default=250)
    p.add_argument("--eval-batches", type=int, default=20)
    p.add_argument("--patience", type=int, default=0, help="Stop after N evals without improvement (0 disables)")
    p.add_argument(
        "--precision", choices=["auto", "fp32", "bf16", "fp16"], default="fp32",
        help="Training autocast precision (defaults to fp32; auto picks bf16 on supported CUDA)",
    )
    p.add_argument(
        "--split-mode", choices=["chronological", "shuffled-docs"], default="chronological",
        help="How to partition the corpus into 90/5/5 train/val/test splits",
    )
    p.add_argument(
        "--document-separator", default=None,
        help="Optional separator (e.g. '\\n\\n') to encode documents with explicit <|bos|>/<|eos|> boundaries",
    )
    p.add_argument("--resume", action="store_true", help="Resume from resume-state.pt in --out")
    p.add_argument("--save-last", action="store_true", help="Also save final checkpoint as fct-1.4-pretrain-last.pt")
    p.add_argument("--no-resume-state", action="store_true", help="Skip writing resume-state.pt")
    p.add_argument("--device", choices=["auto", "cpu", "cuda", "mps"], default="auto")
    p.add_argument("--seed", type=int, default=1337)
    return p.parse_args()


def get_device(name):
    if name == "auto":
        if torch.cuda.is_available():
            return torch.device("cuda")
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return torch.device("mps")
        return torch.device("cpu")
    if name == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA unavailable")
    if name == "mps" and not (
        hasattr(torch.backends, "mps") and torch.backends.mps.is_available()
    ):
        raise RuntimeError("MPS unavailable")
    return torch.device(name)


def resolve_amp_dtype(precision: str, device: torch.device) -> torch.dtype | None:
    """Resolve requested training precision into a safe autocast dtype."""
    if precision == "fp32":
        return None
    if device.type != "cuda":
        if precision == "auto":
            return None
        if precision == "bf16" and device.type == "cpu":
            return torch.bfloat16
        raise RuntimeError(f"Precision {precision!r} is only supported on CUDA (bf16 also works on CPU).")
    if precision == "auto":
        if hasattr(torch.cuda, "is_bf16_supported") and torch.cuda.is_bf16_supported():
            return torch.bfloat16
        return torch.float16
    if precision == "bf16":
        if hasattr(torch.cuda, "is_bf16_supported") and not torch.cuda.is_bf16_supported():
            raise RuntimeError("bf16 is not supported on this CUDA device.")
        return torch.bfloat16
    return torch.float16


def safe_perplexity(loss: float) -> float:
    """Compute perplexity with overflow protection."""
    if not math.isfinite(loss):
        return float("inf")
    return math.exp(min(loss, 80.0))


def lr_at_step(
    step: int,
    total_steps: int,
    warmup_steps: int,
    base_lr: float,
    min_lr_ratio: float,
) -> float:
    """Linear warmup followed by cosine decay."""
    if warmup_steps > 0 and step <= warmup_steps:
        scale = step / max(1, warmup_steps)
    else:
        span = max(1, total_steps - warmup_steps)
        progress = min(1.0, max(0.0, (step - warmup_steps) / span))
        cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
        scale = min_lr_ratio + (1.0 - min_lr_ratio) * cosine
    return base_lr * scale


def build_optimizer_param_groups(model: torch.nn.Module, weight_decay: float) -> list[dict]:
    """Apply weight decay only to 2D+ tensors; skip 1D norms and biases.

    Uses named_parameters() so tied weights (e.g. token_embedding and lm_head)
    appear exactly once.
    """
    decay: list[torch.nn.Parameter] = []
    no_decay: list[torch.nn.Parameter] = []
    seen: set[int] = set()
    for _, param in model.named_parameters():
        if not param.requires_grad or id(param) in seen:
            continue
        seen.add(id(param))
        if param.ndim >= 2:
            decay.append(param)
        else:
            no_decay.append(param)
    groups: list[dict] = []
    if decay:
        groups.append({"params": decay, "weight_decay": weight_decay})
    if no_decay:
        groups.append({"params": no_decay, "weight_decay": 0.0})
    return groups


def save_checkpoint_atomic(payload: dict, destination: Path) -> None:
    """Write a PyTorch checkpoint atomically via a temporary file in the same directory."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{destination.name}.", suffix=".tmp", dir=str(destination.parent)
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        torch.save(payload, tmp_path)
        os.replace(tmp_path, destination)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def save_json_atomic(payload: dict, destination: Path) -> None:
    """Write JSON atomically via a temporary file in the same directory."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{destination.name}.", suffix=".tmp", dir=str(destination.parent)
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        tmp_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_path, destination)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _python_rng_to_json(state: tuple) -> dict:
    version, internal, gauss = state
    return {"version": version, "internal": list(internal), "gauss": gauss}


def _python_rng_from_json(payload: dict) -> tuple:
    return (int(payload["version"]), tuple(int(v) for v in payload["internal"]), payload["gauss"])


def split_corpus(text: str) -> tuple[str, str, str]:
    """Chronologically split text on line boundaries where possible."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Corpus must contain non-empty UTF-8 text.")

    def boundary(target: int) -> int:
        before = text.rfind("\n", 0, target)
        after = text.find("\n", target)
        if before >= 0 and target - before <= max(1, len(text) // 20):
            return before + 1
        if after >= 0:
            return after + 1
        return target

    first = boundary(int(len(text) * 0.90))
    second = boundary(int(len(text) * 0.95))
    if first <= 0 or second <= first or second >= len(text):
        raise ValueError("Corpus is too small to create chronological train/validation/test splits.")
    train_text, val_text, test_text = text[:first], text[first:second], text[second:]
    if not train_text.strip() or not val_text.strip() or not test_text.strip():
        raise ValueError("Each chronological corpus split must contain non-empty text.")
    return train_text, val_text, test_text


def split_corpus_documents(
    text: str,
    separator: str,
    split_mode: str = "chronological",
    seed: int = 1337,
) -> tuple[str, str, str, dict[str, int]]:
    """Split text into 90/5/5 train/val/test preserving whole documents."""
    docs = split_documents(text, separator=separator)
    if len(docs) < 3:
        raise ValueError("Need at least 3 non-empty documents for train/validation/test splits.")
    if split_mode == "shuffled-docs":
        rng = random.Random(seed)
        docs = list(docs)
        rng.shuffle(docs)
    elif split_mode != "chronological":
        raise ValueError(f"Unsupported split_mode: {split_mode!r}")

    n = len(docs)
    n_val = max(1, int(n * 0.05))
    n_test = max(1, int(n * 0.05))
    n_train = n - n_val - n_test
    if n_train < 1:
        n_train = max(1, n - 2)
        n_val = 1
        n_test = n - n_train - n_val

    train_docs = docs[:n_train]
    val_docs = docs[n_train:n_train + n_val]
    test_docs = docs[n_train + n_val:]
    overlap = check_split_overlap(train_docs, val_docs, test_docs)
    return (
        separator.join(train_docs),
        separator.join(val_docs),
        separator.join(test_docs),
        overlap,
    )


def encode_text_with_documents(tokenizer, text: str, document_separator: str | None = None) -> list[int]:
    """Encode raw text or separator-delimited documents with explicit <|bos|>/<|eos|> boundaries."""
    if not document_separator:
        return tokenizer.encode(text).ids
    bos_id = tokenizer.token_to_id("<|bos|>")
    eos_id = tokenizer.token_to_id("<|eos|>")
    if bos_id is None or eos_id is None:
        raise ValueError("Tokenizer is missing <|bos|> or <|eos|> special tokens.")
    token_ids: list[int] = []
    for doc in split_documents(text, separator=document_separator):
        content = tokenizer.encode(doc, add_special_tokens=False).ids
        if content:
            token_ids.append(bos_id)
            token_ids.extend(content)
            token_ids.append(eos_id)
    return token_ids


def make_eval_starts(
    data_len: int,
    block_size: int,
    eval_batches: int,
    batch_size: int,
    seed: int,
) -> torch.Tensor:
    """Create deterministic evaluation window start indices covering the split."""
    max_start = data_len - block_size - 1
    if max_start < 0:
        raise ValueError(
            f"Evaluation split length ({data_len}) must exceed block_size ({block_size})."
        )
    total_windows = eval_batches * batch_size
    if max_start == 0:
        return torch.zeros((eval_batches, batch_size), dtype=torch.long)
    # Prefer evenly spaced windows across the full split when enough span exists.
    if max_start + 1 >= total_windows:
        starts = torch.linspace(0, max_start, steps=total_windows).round().long()
        return starts.view(eval_batches, batch_size)
    generator = torch.Generator().manual_seed(seed)
    return torch.randint(0, max_start + 1, (eval_batches, batch_size), generator=generator)


def main():
    a = args_parser()
    if min(a.steps, a.batch_size, a.eval_interval, a.eval_batches, a.block_size,
           a.gradient_accumulation) < 1:
        raise SystemExit("steps, batch size, eval settings, block size and accumulation must be positive")
    if a.warmup_steps < 0 or a.warmup_steps >= a.steps:
        raise SystemExit("warmup-steps must be non-negative and smaller than steps")
    if not 0.0 <= a.min_learning_rate_ratio <= 1.0:
        raise SystemExit("min-learning-rate-ratio must be between 0 and 1")
    if a.learning_rate <= 0 or a.weight_decay < 0 or a.max_grad_norm <= 0:
        raise SystemExit("learning-rate and max-grad-norm must be positive; weight-decay must be non-negative")
    if a.patience < 0:
        raise SystemExit("patience must be non-negative")
    if a.min_frequency < 1:
        raise SystemExit("min-frequency must be at least 1")

    document_separator = (
        a.document_separator.replace("\\n", "\n").replace("\\t", "\t")
        if a.document_separator is not None else None
    )

    random.seed(a.seed)
    torch.manual_seed(a.seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(a.seed)

    source = Path(a.data)
    if not source.is_file():
        raise SystemExit(f"Corpus file not found: {source}")
    raw = source.read_bytes()
    corpus_sha256 = hashlib.sha256(raw).hexdigest()
    full_text = raw.decode("utf-8")

    secret_findings = scan_for_secrets(full_text)
    if secret_findings:
        print(
            f"WARNING: Detected {len(secret_findings)} potential credential pattern(s) in corpus. "
            "Review data with data_prep.py before training."
        )

    if a.split_mode == "shuffled-docs":
        sep = document_separator or "\n\n"
        train_text, val_text, test_text, split_overlap = split_corpus_documents(
            full_text, sep, split_mode="shuffled-docs", seed=a.seed
        )
        data_split_name = "shuffled-docs-90-5-5"
    elif document_separator is not None:
        train_text, val_text, test_text, split_overlap = split_corpus_documents(
            full_text, document_separator, split_mode="chronological", seed=a.seed
        )
        data_split_name = "chronological-docs-90-5-5"
    else:
        train_text, val_text, test_text = split_corpus(full_text)
        split_overlap = check_split_overlap(
            split_documents(train_text), split_documents(val_text), split_documents(test_text)
        )
        data_split_name = "chronological-90-5-5"

    if any(split_overlap.values()):
        print(f"WARNING: Exact duplicate document overlap detected across splits: {split_overlap}")

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    best_checkpoint_path = out / "fct-1.4-pretrain.pt"
    resume_state_path = out / "resume-state.pt"
    resume_rng_path = out / "resume-rng.json"
    history_path = out / "training-history.jsonl"

    tokenizer_path = Path(a.tokenizer) if a.tokenizer else out / "tokenizer.json"
    if a.resume and not a.tokenizer and tokenizer_path.is_file():
        tokenizer = load_tokenizer(str(tokenizer_path))
    elif a.tokenizer:
        if not tokenizer_path.is_file():
            raise SystemExit(f"Tokenizer file not found: {tokenizer_path}")
        tokenizer = load_tokenizer(str(tokenizer_path))
    else:
        # Important: never fit BPE merges on validation or test examples.
        with tempfile.TemporaryDirectory(prefix="fct14-tokenizer-") as temporary:
            training_text_path = Path(temporary) / "training-only.txt"
            training_text_path.write_text(train_text, encoding="utf-8")
            tokenizer = train_tokenizer(
                str(training_text_path),
                str(tokenizer_path),
                a.vocab_size,
                min_frequency=a.min_frequency,
            )

    special_tokens = validate_tokenizer(tokenizer)
    tok_sha256 = tokenizer_fingerprint(tokenizer_path)

    train_ids = encode_text_with_documents(tokenizer, train_text, document_separator)
    val_ids = encode_text_with_documents(tokenizer, val_text, document_separator)
    test_ids = encode_text_with_documents(tokenizer, test_text, document_separator)
    if min(len(train_ids), len(val_ids), len(test_ids)) <= a.block_size:
        raise SystemExit(
            "Each split needs more than block-size tokens. Use a larger corpus "
            "or a smaller --block-size."
        )

    train = torch.tensor(train_ids, dtype=torch.long)
    val = torch.tensor(val_ids, dtype=torch.long)
    test = torch.tensor(test_ids, dtype=torch.long)
    device = get_device(a.device)
    amp_dtype = resolve_amp_dtype(a.precision, device)
    use_scaler = device.type == "cuda" and amp_dtype == torch.float16

    model = FCT14(
        tokenizer.get_vocab_size(), a.block_size, a.dim, a.layers,
        a.heads, a.kv_heads, a.hidden_dim, a.dropout,
    ).to(device)

    param_groups = build_optimizer_param_groups(model, a.weight_decay)
    adamw_kwargs = {"lr": a.learning_rate, "betas": (0.9, 0.95)}
    if device.type == "cuda":
        try:
            optimizer = torch.optim.AdamW(param_groups, fused=True, **adamw_kwargs)
        except TypeError:
            optimizer = torch.optim.AdamW(param_groups, **adamw_kwargs)
    else:
        optimizer = torch.optim.AdamW(param_groups, **adamw_kwargs)
    scaler = torch.amp.GradScaler("cuda", enabled=use_scaler) if device.type == "cuda" else None

    train_generator = torch.Generator().manual_seed(a.seed)
    val_starts = make_eval_starts(len(val), a.block_size, a.eval_batches, a.batch_size, a.seed + 9001)
    test_starts = make_eval_starts(len(test), a.block_size, a.eval_batches, a.batch_size, a.seed + 19001)

    start_step = 1
    best_val = math.inf
    tokens_seen = 0
    evals_without_improvement = 0
    consecutive_nonfinite = 0

    if a.resume:
        if not resume_state_path.is_file():
            raise SystemExit(f"Resume requested but state file not found: {resume_state_path}")
        resume_state = torch.load(resume_state_path, map_location="cpu", weights_only=True)
        if resume_state.get("architecture") != FCT14.architecture:
            raise ValueError("Resume checkpoint architecture mismatch.")
        if resume_state.get("model_config") != model.config:
            raise ValueError("Resume checkpoint model_config does not match requested arguments.")
        if resume_state.get("tokenizer_sha256") != tok_sha256:
            raise ValueError("Resume checkpoint tokenizer_sha256 does not match current tokenizer.")
        if resume_state.get("corpus_sha256") != corpus_sha256:
            raise ValueError("Resume checkpoint corpus_sha256 does not match current corpus.")
        if resume_state["step"] >= a.steps:
            raise SystemExit(
                f"Resume step ({resume_state['step']}) is already >= requested --steps ({a.steps})."
            )
        model.load_state_dict(resume_state["model_state"], strict=True)
        optimizer.load_state_dict(resume_state["optimizer_state"])
        if scaler is not None and resume_state.get("scaler_state"):
            scaler.load_state_dict(resume_state["scaler_state"])
        start_step = int(resume_state["step"]) + 1
        best_val = float(resume_state["best_validation_loss"])
        tokens_seen = int(resume_state["tokens_seen"])
        evals_without_improvement = int(resume_state.get("evals_without_improvement", 0))
        if "train_generator_state" in resume_state:
            train_generator.set_state(resume_state["train_generator_state"].cpu())
        if "torch_rng_state" in resume_state:
            torch.set_rng_state(resume_state["torch_rng_state"].cpu())
        if device.type == "cuda" and "cuda_rng_state" in resume_state:
            torch.cuda.set_rng_state_all([s.cpu() for s in resume_state["cuda_rng_state"]])
        if resume_rng_path.is_file():
            random.setstate(_python_rng_from_json(json.loads(resume_rng_path.read_text(encoding="utf-8"))))
        print(f"Resumed FCT 1.4 pretraining from step {start_step - 1} (best_val={best_val:.4f}).")

    training_config = {
        "steps": a.steps,
        "batch_size": a.batch_size,
        "gradient_accumulation": a.gradient_accumulation,
        "learning_rate": a.learning_rate,
        "weight_decay": a.weight_decay,
        "max_grad_norm": a.max_grad_norm,
        "warmup_steps": a.warmup_steps,
        "min_learning_rate_ratio": a.min_learning_rate_ratio,
        "eval_interval": a.eval_interval,
        "eval_batches": a.eval_batches,
        "patience": a.patience,
        "precision": a.precision,
        "split_mode": a.split_mode,
        "document_separator": a.document_separator,
        "seed": a.seed,
        "min_frequency": a.min_frequency,
    }

    def autocast_context():
        if amp_dtype is None:
            return contextlib.nullcontext()
        return torch.amp.autocast(device_type=device.type, dtype=amp_dtype)

    def batch(data: torch.Tensor, starts: torch.Tensor | None = None):
        if starts is None:
            starts = torch.randint(
                0, len(data) - a.block_size, (a.batch_size,), generator=train_generator
            )
        x = torch.stack([data[int(s):int(s) + a.block_size] for s in starts])
        y = torch.stack([data[int(s) + 1:int(s) + a.block_size + 1] for s in starts])
        non_blocking = device.type == "cuda"
        return x.to(device, non_blocking=non_blocking), y.to(device, non_blocking=non_blocking)

    @torch.no_grad()
    def evaluate(data: torch.Tensor, starts: torch.Tensor) -> float:
        was_training = model.training
        model.eval()
        losses = []
        try:
            for row in starts:
                x, y = batch(data, row)
                with autocast_context():
                    _, loss = model(x, y)
                losses.append(float(loss.item()))
        finally:
            model.train(was_training)
        return sum(losses) / len(losses)

    def checkpoint_payload(step: int, val_loss: float, model_version: str = MODEL_VERSION) -> dict:
        return {
            "model_state": model.state_dict(),
            "model_config": model.config,
            "architecture": FCT14.architecture,
            "model_version": model_version,
            "tokenizer": TOKENIZER_FORMAT,
            "tokenizer_path": str(tokenizer_path),
            "tokenizer_vocab_size": tokenizer.get_vocab_size(),
            "tokenizer_sha256": tok_sha256,
            "tokenizer_special_tokens": special_tokens,
            "step": step,
            "validation_loss": val_loss,
            "validation_perplexity": safe_perplexity(val_loss),
            "tokens_seen": tokens_seen,
            "corpus_sha256": corpus_sha256,
            "corpus_bytes": len(raw),
            "seed": a.seed,
            "data_split": data_split_name,
            "training_config": training_config,
        }

    def save_resume(step: int) -> None:
        if a.no_resume_state:
            return
        state = {
            "model_state": model.state_dict(),
            "optimizer_state": optimizer.state_dict(),
            "scaler_state": scaler.state_dict() if scaler is not None else None,
            "model_config": model.config,
            "architecture": FCT14.architecture,
            "tokenizer_sha256": tok_sha256,
            "corpus_sha256": corpus_sha256,
            "step": step,
            "best_validation_loss": best_val,
            "tokens_seen": tokens_seen,
            "evals_without_improvement": evals_without_improvement,
            "train_generator_state": train_generator.get_state(),
            "torch_rng_state": torch.get_rng_state(),
        }
        if device.type == "cuda":
            state["cuda_rng_state"] = torch.cuda.get_rng_state_all()
        save_checkpoint_atomic(state, resume_state_path)
        save_json_atomic(_python_rng_to_json(random.getstate()), resume_rng_path)

    optimizer.zero_grad(set_to_none=True)
    param_count = sum(p.numel() for p in model.parameters())
    print(
        f"FCT {MODEL_VERSION} | device={device} | precision={a.precision} | "
        f"vocab={tokenizer.get_vocab_size():,} | tokenizer_sha256={tok_sha256[:12]}..."
    )
    print(
        f"Tokens: {len(train):,} train, {len(val):,} validation, {len(test):,} test | "
        f"parameters={param_count:,} | split={data_split_name}"
    )
    if len(train) < 100_000:
        print("WARNING: Small pretraining corpus; expect limited learning and possible overfitting.")

    history_mode = "a" if (a.resume and history_path.is_file()) else "w"
    start_time = time.monotonic()
    tokens_per_step = a.batch_size * a.block_size * a.gradient_accumulation
    stopped_early = False
    last_step = start_step - 1

    with history_path.open(history_mode, encoding="utf-8") as history_file:
        for step in range(start_step, a.steps + 1):
            model.train()
            total_loss = 0.0
            for _ in range(a.gradient_accumulation):
                x, y = batch(train)
                with autocast_context():
                    _, loss = model(x, y)
                    scaled_loss = loss / a.gradient_accumulation
                if scaler is not None and use_scaler:
                    scaler.scale(scaled_loss).backward()
                else:
                    scaled_loss.backward()
                total_loss += float(loss.detach().item()) / a.gradient_accumulation

            current_lr = lr_at_step(
                step, a.steps, a.warmup_steps, a.learning_rate, a.min_learning_rate_ratio
            )
            for group in optimizer.param_groups:
                group["lr"] = current_lr

            if scaler is not None and use_scaler:
                scaler.unscale_(optimizer)
            grad_norm = float(torch.nn.utils.clip_grad_norm_(model.parameters(), a.max_grad_norm).item())
            if scaler is not None and use_scaler:
                scaler.step(optimizer)
                scaler.update()
            else:
                optimizer.step()
            optimizer.zero_grad(set_to_none=True)

            tokens_seen += tokens_per_step
            last_step = step

            if not math.isfinite(total_loss) or not math.isfinite(grad_norm):
                consecutive_nonfinite += 1
                print(f"WARNING: non-finite training metrics at step {step} (loss={total_loss}, grad_norm={grad_norm})")
                if consecutive_nonfinite >= 3:
                    raise RuntimeError("Aborting pretraining after 3 consecutive non-finite steps.")
            else:
                consecutive_nonfinite = 0

            if step == 1 or step % a.eval_interval == 0 or step == a.steps:
                val_loss = evaluate(val, val_starts)
                val_ppl = safe_perplexity(val_loss)
                elapsed = max(1e-6, time.monotonic() - start_time)
                tok_per_s = ((step - start_step + 1) * tokens_per_step) / elapsed
                print(
                    f"step {step:>6}/{a.steps} train={total_loss:.4f} val={val_loss:.4f} "
                    f"ppl={val_ppl:.2f} lr={current_lr:.2e} gnorm={grad_norm:.3f} tok/s={tok_per_s:,.0f}"
                )
                history_file.write(json.dumps({
                    "step": step,
                    "train_loss": total_loss,
                    "val_loss": val_loss,
                    "val_perplexity": val_ppl if math.isfinite(val_ppl) else None,
                    "lr": current_lr,
                    "grad_norm": grad_norm if math.isfinite(grad_norm) else None,
                    "tokens_seen": tokens_seen,
                    "elapsed_s": round(elapsed, 3),
                    "tokens_per_sec": round(tok_per_s, 1),
                }) + "\n")
                history_file.flush()

                if math.isfinite(val_loss) and val_loss < best_val:
                    best_val = val_loss
                    evals_without_improvement = 0
                    save_checkpoint_atomic(checkpoint_payload(step, best_val), best_checkpoint_path)
                else:
                    evals_without_improvement += 1

                save_resume(step)

                if a.patience > 0 and evals_without_improvement >= a.patience:
                    print(f"Early stopping at step {step} after {evals_without_improvement} evals without improvement.")
                    stopped_early = True
                    break

    if a.save_last and last_step >= start_step:
        final_val = evaluate(val, val_starts)
        save_checkpoint_atomic(checkpoint_payload(last_step, final_val), out / "fct-1.4-pretrain-last.pt")

    if not best_checkpoint_path.is_file():
        raise RuntimeError("Training did not produce a finite validation checkpoint.")
    checkpoint = torch.load(best_checkpoint_path, map_location=device, weights_only=True)
    model.load_state_dict(checkpoint["model_state"], strict=True)
    test_loss = evaluate(test, test_starts)
    summary = {
        "version": MODEL_VERSION,
        "architecture": FCT14.architecture,
        "best_validation_loss": best_val,
        "best_validation_perplexity": safe_perplexity(best_val),
        "held_out_test_loss": test_loss,
        "held_out_test_perplexity": safe_perplexity(test_loss),
        "best_step": checkpoint["step"],
        "last_step": last_step,
        "stopped_early": stopped_early,
        "tokens_seen": tokens_seen,
        "train_tokens": len(train),
        "validation_tokens": len(val),
        "test_tokens": len(test),
        "parameters": param_count,
        "checkpoint": best_checkpoint_path.name,
        "tokenizer": str(tokenizer_path),
        "tokenizer_vocab_size": tokenizer.get_vocab_size(),
        "tokenizer_sha256": tok_sha256,
        "tokenizer_special_tokens": special_tokens,
        "corpus_sha256": corpus_sha256,
        "corpus_bytes": len(raw),
        "data_split": data_split_name,
        "split_overlap_warnings": split_overlap,
        "secret_finding_count": len(secret_findings),
        "tokenizer_fit_split": "train-only" if not a.tokenizer else "pre-existing",
        "training_config": training_config,
    }
    save_json_atomic(summary, out / "training-summary.json")
    print(
        f"Best validation loss={best_val:.4f} (ppl={safe_perplexity(best_val):.2f}) | "
        f"held-out test loss={test_loss:.4f} (ppl={safe_perplexity(test_loss):.2f})"
    )


if __name__ == "__main__":
    main()
