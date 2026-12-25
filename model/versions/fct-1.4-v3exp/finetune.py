"""Supervised instruction fine-tuning for FCT 1.4-V3Exp (MLA + YaRN + MoE + MTP).

Reuses FCT 1.4's hardened conversation loader, turn-aligned window fitter,
strict grouped splitter, orphan-assistant filter, and tokenizer SHA-256 verifier.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import random
import sys
import time
from pathlib import Path

import torch
import torch.nn.functional as F

HERE = Path(__file__).resolve().parent
FCT14_DIR = HERE.parent / "fct-1.4"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(FCT14_DIR) not in sys.path:
    sys.path.append(str(FCT14_DIR))

from model import FCTV3Exp, FCTV3ExpConfig  # noqa: E402
from tokenizer import (  # noqa: E402
    TOKENIZER_FORMAT,
    load_tokenizer,
    tokenizer_fingerprint,
    verify_tokenizer_matches_checkpoint,
)


def _load_fct14_module(name: str, filename: str):
    path = FCT14_DIR / filename
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {path}")
    module = importlib.util.module_from_spec(spec)
    saved_model = sys.modules.get("model")
    saved_pretrain = sys.modules.get("pretrain")
    saved_path = list(sys.path)
    try:
        sys.path.insert(0, str(FCT14_DIR))
        sys.modules.pop("model", None)
        sys.modules.pop("pretrain", None)
        spec.loader.exec_module(module)
    finally:
        sys.path[:] = saved_path
        if saved_model is not None:
            sys.modules["model"] = saved_model
        else:
            sys.modules.pop("model", None)
        if saved_pretrain is not None:
            sys.modules["pretrain"] = saved_pretrain
        else:
            sys.modules.pop("pretrain", None)
    return module


_fct14_pretrain = _load_fct14_module("_fct14_pretrain_for_v3ft", "pretrain.py")
_fct14_finetune = _load_fct14_module("_fct14_finetune_for_v3ft", "finetune.py")

MODEL_VERSION = "1.4-v3exp-instruct"


def parse_args():
    p = argparse.ArgumentParser(description="Instruction fine-tune an FCT 1.4-V3Exp checkpoint.")
    p.add_argument("--data", required=True)
    p.add_argument("--checkpoint", required=True)
    p.add_argument("--tokenizer", required=True)
    p.add_argument("--out", default="model/experiments/fct-1.4-v3exp-instruct.pt")
    p.add_argument("--steps", type=int, default=3000)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--gradient-accumulation", type=int, default=1)
    p.add_argument("--learning-rate", type=float, default=2e-5)
    p.add_argument("--weight-decay", type=float, default=0.01)
    p.add_argument("--max-grad-norm", type=float, default=1.0)
    p.add_argument("--warmup-steps", type=int, default=0)
    p.add_argument("--min-learning-rate-ratio", type=float, default=0.1)
    p.add_argument("--moe-bias-update-speed", type=float, default=5e-4)
    p.add_argument("--eval-interval", type=int, default=200)
    p.add_argument("--seed", type=int, default=1337)
    p.add_argument("--device", choices=["auto", "cpu", "cuda", "mps"], default="auto")
    return p.parse_args()


@torch.no_grad()
def evaluate_dataset(
    model: FCTV3Exp,
    source: list[tuple[list[int], list[bool]]],
    pad_id: int,
    user_token_id: int,
    batch_size: int,
    device: torch.device,
) -> float:
    if not source:
        return float("nan")
    was_training = model.training
    model.eval()
    total_nll = 0.0
    total_tokens = 0
    block_size = model.config.max_seq_len
    try:
        for offset in range(0, len(source), batch_size):
            chunk = source[offset:offset + batch_size]
            windows = [
                _fct14_finetune.slice_window(t, m, block_size, rng=None, user_token_id=user_token_id)
                for t, m in chunk
            ]
            x, y = _fct14_finetune.collate_windows(windows, pad_id, device)
            logits, _ = model(x)
            nll = F.cross_entropy(logits.reshape(-1, logits.size(-1)), y.reshape(-1), ignore_index=-100, reduction="sum")
            active = int((y != -100).sum().item())
            if active > 0:
                total_nll += float(nll.item())
                total_tokens += active
    finally:
        model.train(was_training)
    return (total_nll / total_tokens) if total_tokens else float("nan")


def main():
    a = parse_args()
    if min(a.steps, a.batch_size, a.eval_interval, a.gradient_accumulation) < 1:
        raise SystemExit("steps, batch-size, eval-interval, and gradient-accumulation must be positive")
    if a.warmup_steps < 0 or a.warmup_steps >= a.steps or a.learning_rate <= 0:
        raise SystemExit("Invalid LR / warmup arguments")

    random.seed(a.seed)
    torch.manual_seed(a.seed)
    batch_rng = random.Random(a.seed)

    tokenizer_path = Path(a.tokenizer)
    tokenizer = load_tokenizer(str(tokenizer_path))
    tok_sha256 = tokenizer_fingerprint(tokenizer_path)

    ckpt_path = Path(a.checkpoint)
    parent_sha256 = hashlib.sha256(ckpt_path.read_bytes()).hexdigest()
    checkpoint = torch.load(ckpt_path, map_location="cpu", weights_only=True)
    if checkpoint.get("architecture") != FCTV3Exp.architecture:
        raise ValueError("Checkpoint is not an FCT 1.4-V3Exp checkpoint.")
    special_tokens = verify_tokenizer_matches_checkpoint(tokenizer, tokenizer_path, checkpoint, warn_fn=print)
    pad_id = special_tokens["<|pad|>"]
    user_id = special_tokens["<|user|>"]

    cfg = FCTV3ExpConfig(**checkpoint["model_config"])
    data_path = Path(a.data)
    data_sha256 = hashlib.sha256(data_path.read_bytes()).hexdigest()
    examples, groups, fit_stats = _fct14_finetune.load_examples(
        data_path, tokenizer, cfg.max_seq_len, return_groups=True, return_stats=True
    )
    train_data, val_data, test_data, split_name = _fct14_finetune.split_grouped_examples(
        examples, groups, seed=a.seed
    )

    device = _fct14_pretrain.get_device(a.device)
    model = FCTV3Exp(cfg).to(device)
    model.load_state_dict(checkpoint["model_state"], strict=True)
    param_groups = _fct14_pretrain.build_optimizer_param_groups(model, a.weight_decay)
    optimizer = torch.optim.AdamW(param_groups, lr=a.learning_rate, betas=(0.9, 0.95))

    def make_batch(source):
        windows = [
            _fct14_finetune.slice_window(*batch_rng.choice(source), cfg.max_seq_len, rng=batch_rng, user_token_id=user_id)
            for _ in range(a.batch_size)
        ]
        return _fct14_finetune.collate_windows(windows, pad_id, device)

    output = Path(a.out)
    output.parent.mkdir(parents=True, exist_ok=True)
    summary_path = output.with_name(f"{output.stem}-summary.json")
    best = math.inf
    supervised_tokens = 0
    t0 = time.monotonic()
    optimizer.zero_grad(set_to_none=True)

    for step in range(1, a.steps + 1):
        model.train()
        total_loss = 0.0
        for _ in range(a.gradient_accumulation):
            x, y = make_batch(train_data)
            supervised_tokens += int((y != -100).sum().item())
            _, loss = model(x, y)
            (loss / a.gradient_accumulation).backward()
            total_loss += float(loss.detach().item()) / a.gradient_accumulation

        lr = _fct14_pretrain.lr_at_step(step, a.steps, a.warmup_steps, a.learning_rate, a.min_learning_rate_ratio)
        for grp in optimizer.param_groups:
            grp["lr"] = lr
        torch.nn.utils.clip_grad_norm_(model.parameters(), a.max_grad_norm)
        optimizer.step()
        optimizer.zero_grad(set_to_none=True)
        if a.moe_bias_update_speed > 0:
            model.update_moe_biases(step_size=a.moe_bias_update_speed)

        if step == 1 or step % a.eval_interval == 0 or step == a.steps:
            val_loss = evaluate_dataset(model, val_data, pad_id, user_id, a.batch_size, device)
            print(f"step {step:>6}/{a.steps} train={total_loss:.4f} val={val_loss:.4f} lr={lr:.2e}")
            if math.isfinite(val_loss) and val_loss < best:
                best = val_loss
                _fct14_pretrain.save_checkpoint_atomic({
                    "model_state": model.state_dict(),
                    "model_config": cfg.to_dict(),
                    "architecture": FCTV3Exp.architecture,
                    "model_version": MODEL_VERSION,
                    "tokenizer": TOKENIZER_FORMAT,
                    "tokenizer_path": str(tokenizer_path),
                    "tokenizer_vocab_size": tokenizer.get_vocab_size(),
                    "tokenizer_sha256": tok_sha256,
                    "tokenizer_special_tokens": special_tokens,
                    "training_objective": "assistant-only-supervised-finetuning",
                    "validation_loss": best,
                    "validation_perplexity": _fct14_pretrain.safe_perplexity(best),
                    "step": step,
                    "supervised_tokens_seen": supervised_tokens,
                    "data_sha256": data_sha256,
                    "data_split": split_name,
                    "parent_checkpoint_sha256": parent_sha256,
                    "seed": a.seed,
                }, output)

    if not output.is_file():
        raise RuntimeError("Fine-tuning did not produce a finite validation checkpoint.")
    best_ckpt = torch.load(output, map_location=device, weights_only=True)
    model.load_state_dict(best_ckpt["model_state"], strict=True)
    test_loss = evaluate_dataset(model, test_data, pad_id, user_id, a.batch_size, device)
    summary = {
        "version": MODEL_VERSION,
        "architecture": FCTV3Exp.architecture,
        "best_validation_loss": best,
        "held_out_test_loss": test_loss if math.isfinite(test_loss) else None,
        "best_step": best_ckpt["step"],
        "elapsed_s": round(time.monotonic() - t0, 3),
        "data_split": split_name,
        "data_fitting_stats": fit_stats,
        "tokenizer_sha256": tok_sha256,
        "moe_stats": model.moe_stats(),
    }
    _fct14_pretrain.save_json_atomic(summary, summary_path)
    print(f"Best validation loss: {best:.4f}")
    if math.isfinite(test_loss):
        print(f"Held-out test loss: {test_loss:.4f}")


if __name__ == "__main__":
    main()
