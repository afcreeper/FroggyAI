"""Reproducible single-device pretraining for FCT 1.4-V3Exp (MLA + YaRN + MoE + MTP).

Reuses FCT 1.4's hardened tokenizer.py, data_prep.py, and pretrain helpers so
tokenizer fitting stays strictly train-only with SHA-256 provenance, atomic saves,
decoupled AdamW weight decay, and deterministic validation/test evaluation.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import math
import random
import sys
import tempfile
import time
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
FCT14_DIR = HERE.parent / "fct-1.4"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(FCT14_DIR) not in sys.path:
    sys.path.append(str(FCT14_DIR))

from data_prep import check_split_overlap, scan_for_secrets, split_documents  # noqa: E402
from model import FCTV3Exp, FCTV3ExpConfig  # noqa: E402
from tokenizer import (  # noqa: E402
    TOKENIZER_FORMAT,
    load_tokenizer,
    tokenizer_fingerprint,
    train_tokenizer,
    validate_tokenizer,
)

# Import non-model helpers from fct-1.4/pretrain.py without shadowing v3exp/model.py.
import importlib.util  # noqa: E402


def _load_fct14_module(name: str, filename: str):
    path = FCT14_DIR / filename
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {path}")
    module = importlib.util.module_from_spec(spec)
    saved_model = sys.modules.get("model")
    saved_path = list(sys.path)
    try:
        sys.path.insert(0, str(FCT14_DIR))
        sys.modules.pop("model", None)
        spec.loader.exec_module(module)
    finally:
        sys.path[:] = saved_path
        if saved_model is not None:
            sys.modules["model"] = saved_model
        else:
            sys.modules.pop("model", None)
    return module


_fct14_pretrain = _load_fct14_module("_fct14_pretrain_helpers", "pretrain.py")

MODEL_VERSION = "1.4-v3exp"


def parse_args():
    p = argparse.ArgumentParser(description="Pretrain an FCT 1.4-V3Exp candidate.")
    p.add_argument("--data", required=True, help="UTF-8 corpus you own or are licensed to use")
    p.add_argument("--config", default=str(HERE / "configs" / "fct_v3exp_base.json"), help="V3Exp JSON config preset")
    p.add_argument("--out", default="model/experiments/fct-1.4-v3exp")
    p.add_argument("--tokenizer", default=None, help="Existing compatible tokenizer.json")
    p.add_argument("--vocab-size", type=int, default=16000)
    p.add_argument("--min-frequency", type=int, default=2)
    p.add_argument("--block-size", type=int, default=None, help="Override config max_seq_len training window")
    p.add_argument("--steps", type=int, default=10000)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--gradient-accumulation", type=int, default=1)
    p.add_argument("--learning-rate", type=float, default=3e-4)
    p.add_argument("--weight-decay", type=float, default=0.1)
    p.add_argument("--max-grad-norm", type=float, default=1.0)
    p.add_argument("--warmup-steps", type=int, default=200)
    p.add_argument("--min-learning-rate-ratio", type=float, default=0.1)
    p.add_argument("--moe-bias-update-speed", type=float, default=1e-3, help="Aux-loss-free MoE bias step size")
    p.add_argument("--eval-interval", type=int, default=250)
    p.add_argument("--eval-batches", type=int, default=20)
    p.add_argument("--patience", type=int, default=0)
    p.add_argument("--precision", choices=["auto", "fp32", "bf16", "fp16"], default="fp32")
    p.add_argument("--split-mode", choices=["chronological", "shuffled-docs"], default="chronological")
    p.add_argument("--document-separator", default=None)
    p.add_argument("--resume", action="store_true")
    p.add_argument("--save-last", action="store_true")
    p.add_argument("--no-resume-state", action="store_true")
    p.add_argument("--device", choices=["auto", "cpu", "cuda", "mps"], default="auto")
    p.add_argument("--seed", type=int, default=1337)
    return p.parse_args()


def main():
    a = parse_args()
    if min(a.steps, a.batch_size, a.eval_interval, a.eval_batches, a.gradient_accumulation) < 1:
        raise SystemExit("steps, batch-size, eval settings, and gradient-accumulation must be positive")
    if a.warmup_steps < 0 or a.warmup_steps >= a.steps:
        raise SystemExit("warmup-steps must be non-negative and smaller than steps")
    if a.learning_rate <= 0 or a.weight_decay < 0 or a.max_grad_norm <= 0 or a.moe_bias_update_speed < 0:
        raise SystemExit("Invalid optimizer / MoE bias arguments")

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
        print(f"WARNING: Detected {len(secret_findings)} potential credential pattern(s) in corpus.")

    if a.split_mode == "shuffled-docs":
        train_text, val_text, test_text, split_overlap = _fct14_pretrain.split_corpus_documents(
            full_text, document_separator or "\n\n", split_mode="shuffled-docs", seed=a.seed
        )
        data_split_name = "shuffled-docs-90-5-5"
    elif document_separator is not None:
        train_text, val_text, test_text, split_overlap = _fct14_pretrain.split_corpus_documents(
            full_text, document_separator, split_mode="chronological", seed=a.seed
        )
        data_split_name = "chronological-docs-90-5-5"
    else:
        train_text, val_text, test_text = _fct14_pretrain.split_corpus(full_text)
        split_overlap = check_split_overlap(
            split_documents(train_text), split_documents(val_text), split_documents(test_text)
        )
        data_split_name = "chronological-90-5-5"

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    best_ckpt = out / "fct-1.4-v3exp-pretrain.pt"
    resume_path = out / "resume-state.pt"
    resume_rng_path = out / "resume-rng.json"
    history_path = out / "training-history.jsonl"

    tokenizer_path = Path(a.tokenizer) if a.tokenizer else out / "tokenizer.json"
    if (a.resume and not a.tokenizer and tokenizer_path.is_file()) or a.tokenizer:
        tokenizer = load_tokenizer(str(tokenizer_path))
    else:
        with tempfile.TemporaryDirectory(prefix="fct-v3exp-tok-") as tmp_dir:
            tmp_txt = Path(tmp_dir) / "training-only.txt"
            tmp_txt.write_text(train_text, encoding="utf-8")
            tokenizer = train_tokenizer(
                str(tmp_txt), str(tokenizer_path), a.vocab_size, min_frequency=a.min_frequency
            )

    special_tokens = validate_tokenizer(tokenizer)
    tok_sha256 = tokenizer_fingerprint(tokenizer_path)

    cfg = FCTV3ExpConfig.from_json(a.config)
    cfg.vocab_size = tokenizer.get_vocab_size()
    block_size = a.block_size if a.block_size is not None else cfg.max_seq_len
    if block_size < 1 or block_size > cfg.max_seq_len:
        raise SystemExit(f"--block-size ({block_size}) must be in [1, {cfg.max_seq_len}]")

    train_ids = _fct14_pretrain.encode_text_with_documents(tokenizer, train_text, document_separator)
    val_ids = _fct14_pretrain.encode_text_with_documents(tokenizer, val_text, document_separator)
    test_ids = _fct14_pretrain.encode_text_with_documents(tokenizer, test_text, document_separator)
    if min(len(train_ids), len(val_ids), len(test_ids)) <= block_size:
        raise SystemExit("Each split needs more than block_size tokens.")

    train = torch.tensor(train_ids, dtype=torch.long)
    val = torch.tensor(val_ids, dtype=torch.long)
    test = torch.tensor(test_ids, dtype=torch.long)
    device = _fct14_pretrain.get_device(a.device)
    amp_dtype = _fct14_pretrain.resolve_amp_dtype(a.precision, device)
    use_scaler = device.type == "cuda" and amp_dtype == torch.float16

    model = FCTV3Exp(cfg).to(device)
    param_groups = _fct14_pretrain.build_optimizer_param_groups(model, a.weight_decay)
    optimizer = torch.optim.AdamW(param_groups, lr=a.learning_rate, betas=(0.9, 0.95))
    scaler = torch.amp.GradScaler("cuda", enabled=use_scaler) if device.type == "cuda" else None

    train_gen = torch.Generator().manual_seed(a.seed)
    val_starts = _fct14_pretrain.make_eval_starts(len(val), block_size, a.eval_batches, a.batch_size, a.seed + 9001)
    test_starts = _fct14_pretrain.make_eval_starts(len(test), block_size, a.eval_batches, a.batch_size, a.seed + 19001)

    start_step = 1
    best_val = math.inf
    tokens_seen = 0
    evals_no_improve = 0

    if a.resume:
        if not resume_path.is_file():
            raise SystemExit(f"Resume state not found: {resume_path}")
        state = torch.load(resume_path, map_location="cpu", weights_only=True)
        if state.get("architecture") != FCTV3Exp.architecture or state.get("model_config") != cfg.to_dict():
            raise ValueError("Resume checkpoint architecture/config mismatch.")
        if state.get("tokenizer_sha256") != tok_sha256 or state.get("corpus_sha256") != corpus_sha256:
            raise ValueError("Resume checkpoint tokenizer/corpus SHA-256 mismatch.")
        if state["step"] >= a.steps:
            raise SystemExit(f"Resume step ({state['step']}) >= requested --steps ({a.steps}).")
        model.load_state_dict(state["model_state"], strict=True)
        optimizer.load_state_dict(state["optimizer_state"])
        if scaler is not None and state.get("scaler_state"):
            scaler.load_state_dict(state["scaler_state"])
        start_step = int(state["step"]) + 1
        best_val = float(state["best_validation_loss"])
        tokens_seen = int(state["tokens_seen"])
        evals_no_improve = int(state.get("evals_without_improvement", 0))
        if "train_generator_state" in state:
            train_gen.set_state(state["train_generator_state"].cpu())
        if "torch_rng_state" in state:
            torch.set_rng_state(state["torch_rng_state"].cpu())
        if resume_rng_path.is_file():
            random.setstate(_fct14_pretrain._python_rng_from_json(json.loads(resume_rng_path.read_text(encoding="utf-8"))))

    def amp_ctx():
        return contextlib.nullcontext() if amp_dtype is None else torch.amp.autocast(device_type=device.type, dtype=amp_dtype)

    def make_batch(data: torch.Tensor, starts: torch.Tensor | None = None):
        if starts is None:
            starts = torch.randint(0, len(data) - block_size, (a.batch_size,), generator=train_gen)
        x = torch.stack([data[int(s):int(s) + block_size] for s in starts])
        y = torch.stack([data[int(s) + 1:int(s) + block_size + 1] for s in starts])
        return x.to(device), y.to(device)

    @torch.no_grad()
    def evaluate(data: torch.Tensor, starts: torch.Tensor) -> float:
        was_training = model.training
        model.eval()
        losses = []
        try:
            for row in starts:
                x, y = make_batch(data, row)
                with amp_ctx():
                    model(x, y)
                losses.append(model.last_loss_breakdown["main_loss"])
        finally:
            model.train(was_training)
        return sum(losses) / len(losses)

    def payload(step: int, val_loss: float) -> dict:
        return {
            "model_state": model.state_dict(),
            "model_config": cfg.to_dict(),
            "architecture": FCTV3Exp.architecture,
            "model_version": MODEL_VERSION,
            "tokenizer": TOKENIZER_FORMAT,
            "tokenizer_path": str(tokenizer_path),
            "tokenizer_vocab_size": tokenizer.get_vocab_size(),
            "tokenizer_sha256": tok_sha256,
            "tokenizer_special_tokens": special_tokens,
            "step": step,
            "validation_loss": val_loss,
            "validation_perplexity": _fct14_pretrain.safe_perplexity(val_loss),
            "tokens_seen": tokens_seen,
            "corpus_sha256": corpus_sha256,
            "corpus_bytes": len(raw),
            "seed": a.seed,
            "data_split": data_split_name,
        }

    def save_resume(step: int) -> None:
        if a.no_resume_state:
            return
        _fct14_pretrain.save_checkpoint_atomic({
            "model_state": model.state_dict(),
            "optimizer_state": optimizer.state_dict(),
            "scaler_state": scaler.state_dict() if scaler is not None else None,
            "model_config": cfg.to_dict(),
            "architecture": FCTV3Exp.architecture,
            "tokenizer_sha256": tok_sha256,
            "corpus_sha256": corpus_sha256,
            "step": step,
            "best_validation_loss": best_val,
            "tokens_seen": tokens_seen,
            "evals_without_improvement": evals_no_improve,
            "train_generator_state": train_gen.get_state(),
            "torch_rng_state": torch.get_rng_state(),
        }, resume_path)
        _fct14_pretrain.save_json_atomic(_fct14_pretrain._python_rng_to_json(random.getstate()), resume_rng_path)

    tokens_per_step = a.batch_size * block_size * a.gradient_accumulation
    param_count = sum(p.numel() for p in model.parameters())
    print(
        f"FCT-V3Exp | device={device} | vocab={cfg.vocab_size:,} | params={param_count:,} "
        f"| mtp_depth={cfg.mtp_depth} | experts={cfg.n_routed_experts}+{cfg.n_shared_experts}shared"
    )
    optimizer.zero_grad(set_to_none=True)
    t0 = time.monotonic()
    last_step = start_step - 1
    stopped_early = False

    with history_path.open("a" if (a.resume and history_path.is_file()) else "w", encoding="utf-8") as hist:
        for step in range(start_step, a.steps + 1):
            model.train()
            total_loss = 0.0
            main_loss_sum = 0.0
            mtp_loss_sum = 0.0
            for _ in range(a.gradient_accumulation):
                x, y = make_batch(train)
                with amp_ctx():
                    _, loss = model(x, y)
                    scaled = loss / a.gradient_accumulation
                if scaler is not None and use_scaler:
                    scaler.scale(scaled).backward()
                else:
                    scaled.backward()
                bd = model.last_loss_breakdown
                total_loss += bd["total_loss"] / a.gradient_accumulation
                main_loss_sum += bd["main_loss"] / a.gradient_accumulation
                mtp_loss_sum += bd["mtp_loss"] / a.gradient_accumulation

            lr = _fct14_pretrain.lr_at_step(step, a.steps, a.warmup_steps, a.learning_rate, a.min_learning_rate_ratio)
            for grp in optimizer.param_groups:
                grp["lr"] = lr
            if scaler is not None and use_scaler:
                scaler.unscale_(optimizer)
            grad_norm = float(torch.nn.utils.clip_grad_norm_(model.parameters(), a.max_grad_norm).item())
            if scaler is not None and use_scaler:
                scaler.step(optimizer)
                scaler.update()
            else:
                optimizer.step()
            optimizer.zero_grad(set_to_none=True)

            # DeepSeek-V3 auxiliary-loss-free MoE load-balancing bias update.
            if a.moe_bias_update_speed > 0:
                model.update_moe_biases(step_size=a.moe_bias_update_speed)

            tokens_seen += tokens_per_step
            last_step = step

            if step == 1 or step % a.eval_interval == 0 or step == a.steps:
                val_loss = evaluate(val, val_starts)
                val_ppl = _fct14_pretrain.safe_perplexity(val_loss)
                elapsed = max(1e-6, time.monotonic() - t0)
                moe_info = model.moe_stats()
                print(
                    f"step {step:>6}/{a.steps} main={main_loss_sum:.4f} mtp={mtp_loss_sum:.4f} "
                    f"val={val_loss:.4f} ppl={val_ppl:.2f} lr={lr:.2e} gnorm={grad_norm:.3f}"
                )
                hist.write(json.dumps({
                    "step": step,
                    "main_loss": main_loss_sum,
                    "mtp_loss": mtp_loss_sum,
                    "total_loss": total_loss,
                    "val_loss": val_loss,
                    "val_perplexity": val_ppl if math.isfinite(val_ppl) else None,
                    "lr": lr,
                    "grad_norm": grad_norm if math.isfinite(grad_norm) else None,
                    "moe_stats": moe_info,
                    "tokens_seen": tokens_seen,
                    "elapsed_s": round(elapsed, 3),
                }) + "\n")
                hist.flush()

                if math.isfinite(val_loss) and val_loss < best_val:
                    best_val = val_loss
                    evals_no_improve = 0
                    _fct14_pretrain.save_checkpoint_atomic(payload(step, best_val), best_ckpt)
                else:
                    evals_no_improve += 1
                save_resume(step)
                if a.patience > 0 and evals_no_improve >= a.patience:
                    stopped_early = True
                    break

    if a.save_last and last_step >= start_step:
        _fct14_pretrain.save_checkpoint_atomic(payload(last_step, evaluate(val, val_starts)), out / "fct-1.4-v3exp-pretrain-last.pt")

    if not best_ckpt.is_file():
        raise RuntimeError("Pretraining did not produce a finite validation checkpoint.")
    best_data = torch.load(best_ckpt, map_location=device, weights_only=True)
    model.load_state_dict(best_data["model_state"], strict=True)
    test_loss = evaluate(test, test_starts)
    summary = {
        "version": MODEL_VERSION,
        "architecture": FCTV3Exp.architecture,
        "best_validation_loss": best_val,
        "best_validation_perplexity": _fct14_pretrain.safe_perplexity(best_val),
        "held_out_test_loss": test_loss,
        "held_out_test_perplexity": _fct14_pretrain.safe_perplexity(test_loss),
        "best_step": best_data["step"],
        "last_step": last_step,
        "stopped_early": stopped_early,
        "tokens_seen": tokens_seen,
        "parameters": param_count,
        "checkpoint": best_ckpt.name,
        "tokenizer": str(tokenizer_path),
        "tokenizer_vocab_size": tokenizer.get_vocab_size(),
        "tokenizer_sha256": tok_sha256,
        "tokenizer_special_tokens": special_tokens,
        "corpus_sha256": corpus_sha256,
        "data_split": data_split_name,
        "split_overlap_warnings": split_overlap,
        "secret_finding_count": len(secret_findings),
        "moe_stats": model.moe_stats(),
        "model_config": cfg.to_dict(),
    }
    _fct14_pretrain.save_json_atomic(summary, out / "training-summary.json")
    print(f"Best validation loss={best_val:.4f} | held-out test loss={test_loss:.4f}")


if __name__ == "__main__":
    main()
