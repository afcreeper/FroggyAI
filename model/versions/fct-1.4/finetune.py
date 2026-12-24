"""Supervised instruction fine-tuning for FCT 1.4.

Input JSONL: {"messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}]}
Only assistant response tokens contribute to the loss. This teaches response
format and instruction-following; it does not replace large-scale pretraining.
"""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path

import torch

from model import FCT14
from tokenizer import load_tokenizer


def parse_args():
    p = argparse.ArgumentParser(description="Instruction fine-tune an FCT 1.4 checkpoint.")
    p.add_argument("--data", required=True, help="JSONL conversations with messages arrays")
    p.add_argument("--checkpoint", required=True, help="FCT 1.4 pretraining checkpoint")
    p.add_argument("--tokenizer", required=True, help="Matching tokenizer.json")
    p.add_argument("--out", default="model/experiments/fct-1.4-instruct.pt")
    p.add_argument("--steps", type=int, default=3000)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--learning-rate", type=float, default=2e-5)
    p.add_argument("--eval-interval", type=int, default=200)
    p.add_argument("--seed", type=int, default=1337)
    p.add_argument("--device", choices=["auto", "cpu", "cuda", "mps"], default="auto")
    return p.parse_args()


def device_for(name):
    if name == "auto":
        if torch.cuda.is_available():
            return torch.device("cuda")
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return torch.device("mps")
        return torch.device("cpu")
    if name == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable")
    if name == "mps" and not (hasattr(torch.backends, "mps") and torch.backends.mps.is_available()):
        raise RuntimeError("MPS is unavailable")
    return torch.device(name)


def load_examples(path: Path, tokenizer, block_size: int):
    ids = {name: tokenizer.token_to_id(name) for name in
           ("<|bos|>", "<|eos|>", "<|user|>", "<|assistant|>")}
    if any(value is None for value in ids.values()):
        raise ValueError("Tokenizer is missing FCT 1.4 chat special tokens.")

    examples = []
    with path.open(encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                item = json.loads(line)
                messages = item["messages"]
                if not isinstance(messages, list) or not messages:
                    raise ValueError("messages must be a non-empty list")
                tokens = [ids["<|bos|>"]]
                supervised = [False]
                for message in messages:
                    role = message["role"]
                    if role not in ("user", "assistant"):
                        raise ValueError("only user and assistant roles are supported")
                    text = message["content"]
                    if not isinstance(text, str) or not text.strip():
                        raise ValueError("message content must be non-empty text")
                    tokens.append(ids[f"<|{role}|>"])
                    supervised.append(False)
                    content_ids = tokenizer.encode(text, add_special_tokens=False).ids
                    tokens.extend(content_ids)
                    supervised.extend([role == "assistant"] * len(content_ids))
                    if role == "assistant":
                        tokens.append(ids["<|eos|>"])
                        supervised.append(True)
                # Keep the newest context when a conversation exceeds the window.
                tokens = tokens[-(block_size + 1):]
                supervised = supervised[-(block_size + 1):]
                if len(tokens) >= 3 and any(supervised[1:]):
                    examples.append((tokens, supervised))
            except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
                raise ValueError(f"Invalid conversation at line {line_number}: {exc}") from exc
    if len(examples) < 2:
        raise ValueError("Need at least two valid conversations for train/validation.")
    return examples


def main():
    a = parse_args()
    if min(a.steps, a.batch_size, a.eval_interval) < 1 or a.learning_rate <= 0:
        raise SystemExit("steps, batch-size, eval-interval and learning-rate must be positive")
    random.seed(a.seed)
    torch.manual_seed(a.seed)

    tokenizer = load_tokenizer(a.tokenizer)
    checkpoint = torch.load(a.checkpoint, map_location="cpu", weights_only=True)
    if checkpoint.get("architecture") != FCT14.architecture:
        raise ValueError("Checkpoint is not an FCT 1.4 checkpoint.")
    if checkpoint.get("tokenizer_vocab_size") != tokenizer.get_vocab_size():
        raise ValueError("Tokenizer vocabulary size does not match the checkpoint.")

    examples = load_examples(Path(a.data), tokenizer, checkpoint["model_config"]["block_size"])
    random.shuffle(examples)
    split = max(1, int(len(examples) * 0.95))
    train_data, val_data = examples[:split], examples[split:]
    if not val_data:
        train_data, val_data = examples[:-1], examples[-1:]

    device = device_for(a.device)
    model = FCT14(**checkpoint["model_config"]).to(device)
    model.load_state_dict(checkpoint["model_state"])
    optimizer = torch.optim.AdamW(model.parameters(), lr=a.learning_rate, weight_decay=0.01)

    def make_batch(source):
        xs, ys = [], []
        for _ in range(a.batch_size):
            tokens, mask = random.choice(source)
            start = random.randrange(0, len(tokens) - 1)
            end = min(start + model.config["block_size"] + 1, len(tokens))
            x = tokens[start:end - 1]
            y = tokens[start + 1:end]
            target_mask = mask[start + 1:end]
            labels = [token if enabled else -100 for token, enabled in zip(y, target_mask)]
            if not any(token != -100 for token in labels):
                # Fall back to a window that contains supervised assistant tokens.
                candidates = [i for i in range(len(tokens) - 1) if mask[i + 1]]
                pos = random.choice(candidates)
                start = max(0, min(pos - model.config["block_size"] // 2,
                                   len(tokens) - model.config["block_size"] - 1))
                end = min(start + model.config["block_size"] + 1, len(tokens))
                x, y = tokens[start:end - 1], tokens[start + 1:end]
                target_mask = mask[start + 1:end]
                labels = [token if enabled else -100 for token, enabled in zip(y, target_mask)]
            xs.append(torch.tensor(x, dtype=torch.long))
            ys.append(torch.tensor(labels, dtype=torch.long))
        max_len = max(len(row) for row in xs)
        pad_id = tokenizer.token_to_id("<|pad|>")
        xb = torch.full((a.batch_size, max_len), pad_id, dtype=torch.long)
        yb = torch.full((a.batch_size, max_len), -100, dtype=torch.long)
        for i, (x, y) in enumerate(zip(xs, ys)):
            xb[i, :len(x)] = x
            yb[i, :len(y)] = y
        return xb.to(device), yb.to(device)

    @torch.no_grad()
    def evaluate(source):
        was_training = model.training
        model.eval()
        values = []
        for _ in range(min(20, max(1, len(source)))):
            x, y = make_batch(source)
            _, loss = model(x, y)
            values.append(float(loss))
        model.train(was_training)
        return sum(values) / len(values)

    best = float("inf")
    for step in range(1, a.steps + 1):
        model.train()
        x, y = make_batch(train_data)
        _, loss = model(x, y)
        optimizer.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        optimizer.step()

        if step == 1 or step % a.eval_interval == 0 or step == a.steps:
            val_loss = evaluate(val_data)
            print(f"step {step}/{a.steps} train={loss.item():.4f} validation={val_loss:.4f}")
            if torch.isfinite(torch.tensor(val_loss)) and val_loss < best:
                best = val_loss
                output = Path(a.out)
                output.parent.mkdir(parents=True, exist_ok=True)
                torch.save({
                    "model_state": model.state_dict(),
                    "model_config": model.config,
                    "architecture": FCT14.architecture,
                    "model_version": "1.4-instruct",
                    "tokenizer": "bpe-bytelevel-v1",
                    "tokenizer_vocab_size": tokenizer.get_vocab_size(),
                    "training_objective": "assistant-only-supervised-finetuning",
                    "validation_loss": best,
                    "step": step,
                }, output)
    print(f"Best validation loss: {best:.4f}")


if __name__ == "__main__":
    main()
