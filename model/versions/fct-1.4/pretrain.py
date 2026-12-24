"""Reproducible next-token pretraining for FCT 1.4.

The tokenizer is fitted on the training split only. Validation and test text
remain held out from tokenizer training and gradient updates.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import tempfile
from pathlib import Path

import torch

from model import FCT14
from tokenizer import load_tokenizer, train_tokenizer


def args_parser():
    p = argparse.ArgumentParser(description="Pretrain an FCT 1.4 candidate.")
    p.add_argument("--data", required=True, help="UTF-8 corpus you own or are licensed to use")
    p.add_argument("--out", default="model/experiments/fct-1.4")
    p.add_argument("--tokenizer", default=None, help="Existing compatible tokenizer JSON")
    p.add_argument("--vocab-size", type=int, default=16000)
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
    p.add_argument("--warmup-steps", type=int, default=200)
    p.add_argument("--min-learning-rate-ratio", type=float, default=0.1)
    p.add_argument("--eval-interval", type=int, default=250)
    p.add_argument("--eval-batches", type=int, default=20)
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


def main():
    a = args_parser()
    if min(a.steps, a.batch_size, a.eval_interval, a.eval_batches, a.block_size,
           a.gradient_accumulation) < 1:
        raise SystemExit("steps, batch size, eval settings, block size and accumulation must be positive")
    if a.warmup_steps < 0 or a.warmup_steps >= a.steps:
        raise SystemExit("warmup-steps must be non-negative and smaller than steps")
    if not 0.0 <= a.min_learning_rate_ratio <= 1.0:
        raise SystemExit("min-learning-rate-ratio must be between 0 and 1")
    if a.learning_rate <= 0:
        raise SystemExit("learning-rate must be positive")

    random.seed(a.seed)
    torch.manual_seed(a.seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(a.seed)

    source = Path(a.data)
    raw = source.read_bytes()
    full_text = raw.decode("utf-8")
    train_text, val_text, test_text = split_corpus(full_text)

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    tokenizer_path = Path(a.tokenizer) if a.tokenizer else out / "tokenizer.json"
    if a.tokenizer:
        if not tokenizer_path.is_file():
            raise SystemExit(f"Tokenizer file not found: {tokenizer_path}")
        tokenizer = load_tokenizer(str(tokenizer_path))
    else:
        # Important: never fit BPE merges on validation or test examples.
        with tempfile.TemporaryDirectory(prefix="fct14-tokenizer-") as temporary:
            training_text_path = Path(temporary) / "training-only.txt"
            training_text_path.write_text(train_text, encoding="utf-8")
            tokenizer = train_tokenizer(
                str(training_text_path), str(tokenizer_path), a.vocab_size
            )

    train_ids = tokenizer.encode(train_text).ids
    val_ids = tokenizer.encode(val_text).ids
    test_ids = tokenizer.encode(test_text).ids
    if min(len(train_ids), len(val_ids), len(test_ids)) <= a.block_size + 1:
        raise SystemExit(
            "Each split needs more than block-size + 1 tokens. Use a larger corpus "
            "or a smaller --block-size."
        )

    train = torch.tensor(train_ids, dtype=torch.long)
    val = torch.tensor(val_ids, dtype=torch.long)
    test = torch.tensor(test_ids, dtype=torch.long)
    device = get_device(a.device)
    model = FCT14(
        tokenizer.get_vocab_size(), a.block_size, a.dim, a.layers,
        a.heads, a.kv_heads, a.hidden_dim, a.dropout,
    ).to(device)
    optimizer = torch.optim.AdamW(
        model.parameters(), lr=a.learning_rate, weight_decay=0.1, betas=(0.9, 0.95)
    )

    def batch(data, starts=None):
        if starts is None:
            starts = torch.randint(0, len(data) - a.block_size - 1, (a.batch_size,))
        x = torch.stack([
            data[int(start):int(start) + a.block_size] for start in starts
        ]).to(device)
        y = torch.stack([
            data[int(start) + 1:int(start) + a.block_size + 1] for start in starts
        ]).to(device)
        return x, y

    @torch.no_grad()
    def evaluate(data):
        was_training = model.training
        model.eval()
        generator = torch.Generator().manual_seed(a.seed + 9001)
        starts = torch.randint(
            0, len(data) - a.block_size - 1,
            (a.eval_batches, a.batch_size), generator=generator,
        )
        losses = []
        try:
            for row in starts:
                x, y = batch(data, row)
                _, loss = model(x, y)
                losses.append(float(loss.item()))
        finally:
            model.train(was_training)
        return sum(losses) / len(losses)

    best_val = math.inf
    optimizer.zero_grad(set_to_none=True)
    print(f"FCT 1.4 | device={device} | vocab={tokenizer.get_vocab_size():,}")
    print(
        f"Tokens: {len(train):,} train, {len(val):,} validation, "
        f"{len(test):,} test | parameters={sum(p.numel() for p in model.parameters()):,}"
    )
    if len(train) < 100_000:
        print("WARNING: Small pretraining corpus; expect limited learning and possible overfitting.")

    for step in range(1, a.steps + 1):
        model.train()
        total_loss = 0.0
        for _ in range(a.gradient_accumulation):
            x, y = batch(train)
            _, loss = model(x, y)
            (loss / a.gradient_accumulation).backward()
            total_loss += loss.detach().item() / a.gradient_accumulation

        if step <= a.warmup_steps:
            lr_scale = step / max(1, a.warmup_steps)
        else:
            span = max(1, a.steps - a.warmup_steps)
            progress = min(1.0, (step - a.warmup_steps) / span)
            cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
            lr_scale = a.min_learning_rate_ratio + (
                1.0 - a.min_learning_rate_ratio
            ) * cosine
        current_lr = a.learning_rate * lr_scale
        for group in optimizer.param_groups:
            group["lr"] = current_lr

        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        optimizer.step()
        optimizer.zero_grad(set_to_none=True)

        if step == 1 or step % a.eval_interval == 0 or step == a.steps:
            val_loss = evaluate(val)
            print(
                f"step {step:>6}/{a.steps} train={total_loss:.4f} "
                f"val={val_loss:.4f} lr={current_lr:.2e}"
            )
            if math.isfinite(val_loss) and val_loss < best_val:
                best_val = val_loss
                torch.save({
                    "model_state": model.state_dict(),
                    "model_config": model.config,
                    "architecture": FCT14.architecture,
                    "model_version": "1.4.1",
                    "tokenizer": "bpe-bytelevel-v1",
                    "tokenizer_path": str(tokenizer_path),
                    "tokenizer_vocab_size": tokenizer.get_vocab_size(),
                    "step": step,
                    "validation_loss": best_val,
                    "corpus_sha256": hashlib.sha256(raw).hexdigest(),
                    "corpus_bytes": len(raw),
                    "seed": a.seed,
                    "data_split": "chronological-90-5-5",
                }, out / "fct-1.4-pretrain.pt")

    if not (out / "fct-1.4-pretrain.pt").is_file():
        raise RuntimeError("Training did not produce a finite validation checkpoint.")
    checkpoint = torch.load(
        out / "fct-1.4-pretrain.pt", map_location=device, weights_only=True
    )
    model.load_state_dict(checkpoint["model_state"])
    test_loss = evaluate(test)
    summary = {
        "version": "1.4.1",
        "architecture": FCT14.architecture,
        "best_validation_loss": best_val,
        "held_out_test_loss": test_loss,
        "best_step": checkpoint["step"],
        "checkpoint": "fct-1.4-pretrain.pt",
        "tokenizer": str(tokenizer_path),
        "tokenizer_vocab_size": tokenizer.get_vocab_size(),
        "data_split": "chronological-90-5-5",
        "tokenizer_fit_split": "train-only",
    }
    (out / "training-summary.json").write_text(
        json.dumps(summary, indent=2), encoding="utf-8"
    )
    print(f"Best validation loss={best_val:.4f} | held-out test loss={test_loss:.4f}")


if __name__ == "__main__":
    main()
