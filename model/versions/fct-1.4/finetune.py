"""Supervised instruction fine-tuning for FCT 1.4.

Input JSONL: {"messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}]}
Optional "conversation_id" groups related rows so turns from one conversation
cannot leak across train, validation, and held-out test splits.

Only assistant response tokens (including <|eos|>) contribute to the loss.
This teaches response format and instruction-following; it does not replace
large-scale pretraining.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import math
import random
import time
from collections import defaultdict
from pathlib import Path

import torch
import torch.nn.functional as F

from model import FCT14
from pretrain import (
    build_optimizer_param_groups,
    lr_at_step,
    resolve_amp_dtype,
    safe_perplexity,
    save_checkpoint_atomic,
    save_json_atomic,
)
from tokenizer import (
    TOKENIZER_FORMAT,
    load_tokenizer,
    tokenizer_fingerprint,
    verify_tokenizer_matches_checkpoint,
)

MODEL_VERSION = "1.4.2-instruct"


def parse_args():
    p = argparse.ArgumentParser(description="Instruction fine-tune an FCT 1.4 checkpoint.")
    p.add_argument("--data", required=True, help="JSONL conversations with messages arrays")
    p.add_argument("--checkpoint", required=True, help="FCT 1.4 pretraining checkpoint")
    p.add_argument("--tokenizer", required=True, help="Matching tokenizer.json")
    p.add_argument("--out", default="model/experiments/fct-1.4-instruct.pt")
    p.add_argument("--steps", type=int, default=3000)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--gradient-accumulation", type=int, default=1)
    p.add_argument("--learning-rate", type=float, default=2e-5)
    p.add_argument("--weight-decay", type=float, default=0.01)
    p.add_argument("--max-grad-norm", type=float, default=1.0)
    p.add_argument("--warmup-steps", type=int, default=0)
    p.add_argument("--min-learning-rate-ratio", type=float, default=0.1)
    p.add_argument("--eval-interval", type=int, default=200)
    p.add_argument("--patience", type=int, default=0, help="Stop after N evals without improvement (0 disables)")
    p.add_argument(
        "--precision", choices=["auto", "fp32", "bf16", "fp16"], default="fp32",
        help="Training autocast precision (defaults to fp32)",
    )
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


def fit_conversation_to_window(
    turns: list[tuple[str, list[int], list[bool]]],
    bos_id: int,
    block_size: int,
) -> tuple[list[int], list[bool], str]:
    """Fit tokenized (role, tokens, supervised) turns into block_size + 1 tokens.

    Guarantees that whenever a conversation contains a user turn before an
    assistant turn, the resulting sequence begins with <|bos|>, preserves the
    full user prompt preceding the assistant turn, and never trains on an
    orphaned tail of an assistant response.

    Returns (tokens, supervised, status) where status is one of:
    "full", "dropped_older_turns", "truncated_assistant", "skipped_overlong_prompt",
    or "no_supervised_tokens".
    """
    max_len = block_size + 1
    full_tokens = [bos_id]
    full_mask = [False]
    for _, t, m in turns:
        full_tokens.extend(t)
        full_mask.extend(m)

    if len(full_tokens) <= max_len:
        if len(full_tokens) < 3 or not any(full_mask[1:]):
            return [], [], "no_supervised_tokens"
        return full_tokens, full_mask, "full"

    asst_indices = [i for i, (role, _, m) in enumerate(turns) if role == "assistant" and any(m)]
    if not asst_indices:
        return [], [], "no_supervised_tokens"
    last_asst = asst_indices[-1]
    prior_users = [i for i in range(last_asst) if turns[i][0] == "user"]
    anchor_start = prior_users[-1] if prior_users else 0

    def assemble(start_idx: int, end_idx: int) -> tuple[list[int], list[bool]]:
        toks = [bos_id]
        msk = [False]
        for _, t, m in turns[start_idx:end_idx + 1]:
            toks.extend(t)
            msk.extend(m)
        return toks, msk

    min_tokens, min_mask = assemble(anchor_start, last_asst)
    if len(min_tokens) <= max_len:
        # Greedily include earlier complete turns while keeping start at a user turn when possible.
        best_start = anchor_start
        candidate = anchor_start - 1
        while candidate >= 0:
            if prior_users and turns[candidate][0] != "user":
                candidate -= 1
                continue
            cand_tokens, _ = assemble(candidate, last_asst)
            if len(cand_tokens) <= max_len:
                best_start = candidate
                candidate -= 1
            else:
                break
        kept_tokens, kept_mask = assemble(best_start, last_asst)
        if len(kept_tokens) < 3 or not any(kept_mask[1:]):
            return [], [], "no_supervised_tokens"
        return kept_tokens, kept_mask, "dropped_older_turns"

    # Single final (user -> assistant) pair exceeds block_size + 1:
    # keep full user context + <|assistant|> and right-truncate only the assistant reply
    # (omitting <|eos|> so the model is not trained to stop mid-sentence).
    prefix_tokens = [bos_id]
    prefix_mask = [False]
    for _, t, m in turns[anchor_start:last_asst]:
        prefix_tokens.extend(t)
        prefix_mask.extend(m)

    asst_tokens, asst_mask = turns[last_asst][1], turns[last_asst][2]
    # asst_tokens[0] is <|assistant|> (unsupervised). Keep it + as many content tokens as fit.
    room = max_len - len(prefix_tokens) - 1
    if room < 1:
        return [], [], "skipped_overlong_prompt"

    content_tokens = asst_tokens[1:1 + room]
    content_mask = asst_mask[1:1 + room]
    # If truncation cut off the original <|eos|>, avoid appending a synthetic <|eos|>.
    combined_tokens = prefix_tokens + [asst_tokens[0]] + content_tokens
    combined_mask = prefix_mask + [asst_mask[0]] + content_mask
    if len(combined_tokens) < 3 or not any(combined_mask[1:]):
        return [], [], "no_supervised_tokens"
    return combined_tokens, combined_mask, "truncated_assistant"


def load_examples(
    path: Path,
    tokenizer,
    block_size: int,
    *,
    return_groups: bool = False,
    return_stats: bool = False,
    allow_assistant_without_user: bool = False,
):
    """Load and tokenize supervised conversations with assistant-only loss masks.

    Preserves the full conversation whenever it fits in block_size + 1 tokens.
    When longer, fits complete turns aligned on <|user|> boundaries and never
    blindly slices away the user question.

    By default, conversations containing an assistant turn with no preceding
    user turn are safely skipped so training never learns unprompted answers.
    """
    ids = {
        name: tokenizer.token_to_id(name)
        for name in ("<|pad|>", "<|bos|>", "<|eos|>", "<|user|>", "<|assistant|>")
    }
    missing = [name for name, value in ids.items() if value is None]
    if missing:
        raise ValueError(f"Tokenizer is missing FCT 1.4 chat special tokens: {', '.join(missing)}")

    examples: list[tuple[list[int], list[bool]]] = []
    groups: list[str] = []
    stats = {
        "full": 0,
        "dropped_older_turns": 0,
        "truncated_assistant": 0,
        "skipped_overlong_prompts": 0,
        "skipped_assistant_without_user": 0,
        "no_supervised_tokens": 0,
        "assistant_without_user": 0,
    }

    with path.open(encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                item = json.loads(line)
                if not isinstance(item, dict):
                    raise ValueError("row must be a JSON object")
                messages = item["messages"]
                if not isinstance(messages, list) or not messages:
                    raise ValueError("messages must be a non-empty list")

                turns: list[tuple[str, list[int], list[bool]]] = []
                saw_user = False
                has_orphan_assistant = False
                for message in messages:
                    if not isinstance(message, dict):
                        raise ValueError("each message must be a JSON object")
                    role = message["role"]
                    if role not in ("user", "assistant"):
                        raise ValueError("only user and assistant roles are supported")
                    text = message["content"]
                    if not isinstance(text, str) or not text.strip():
                        raise ValueError("message content must be non-empty text")
                    if role == "user":
                        saw_user = True
                    elif not saw_user:
                        stats["assistant_without_user"] += 1
                        has_orphan_assistant = True

                    turn_tokens = [ids[f"<|{role}|>"]]
                    turn_mask = [False]
                    content_ids = tokenizer.encode(text, add_special_tokens=False).ids
                    turn_tokens.extend(content_ids)
                    turn_mask.extend([role == "assistant"] * len(content_ids))
                    if role == "assistant":
                        turn_tokens.append(ids["<|eos|>"])
                        turn_mask.append(True)
                    turns.append((role, turn_tokens, turn_mask))

                if has_orphan_assistant and not allow_assistant_without_user:
                    stats["skipped_assistant_without_user"] += 1
                    continue

                tokens, supervised, status = fit_conversation_to_window(
                    turns, ids["<|bos|>"], block_size
                )
                if status == "skipped_overlong_prompt":
                    stats["skipped_overlong_prompts"] += 1
                    continue
                if status == "no_supervised_tokens":
                    stats["no_supervised_tokens"] += 1
                    continue
                stats[status] += 1

                examples.append((tokens, supervised))
                conv_id = item.get("conversation_id")
                if isinstance(conv_id, str) and conv_id.strip():
                    groups.append(f"id:{conv_id.strip()}")
                else:
                    canonical = json.dumps(messages, ensure_ascii=False, sort_keys=True)
                    groups.append(f"hash:{hashlib.sha256(canonical.encode('utf-8')).hexdigest()}")
            except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
                raise ValueError(f"Invalid conversation at line {line_number}: {exc}") from exc

    if stats["skipped_assistant_without_user"]:
        print(
            f"WARNING: Skipped {stats['skipped_assistant_without_user']} conversation(s) containing "
            "an assistant message with no preceding user turn."
        )
    elif stats["assistant_without_user"]:
        print(
            f"WARNING: {stats['assistant_without_user']} assistant message(s) appeared without a preceding user turn."
        )
    if len(examples) < 2:
        raise ValueError("Need at least two valid conversations for train/validation.")
    if stats["dropped_older_turns"]:
        print(
            f"INFO: Dropped older complete turns on {stats['dropped_older_turns']} long conversation(s) "
            "to keep recent user/assistant context inside block_size."
        )
    if stats["truncated_assistant"]:
        print(
            f"WARNING: Right-truncated {stats['truncated_assistant']} long assistant response(s) "
            "so the full user prompt stayed inside block_size (omitted <|eos|> at cut)."
        )
    if stats["skipped_overlong_prompts"]:
        print(
            f"WARNING: Skipped {stats['skipped_overlong_prompts']} conversation(s) whose user prompt "
            "exceeded block_size without leaving room for any assistant token."
        )

    if return_groups and return_stats:
        return examples, groups, stats
    if return_groups:
        return examples, groups
    if return_stats:
        return examples, stats
    return examples


def split_grouped_examples(
    examples: list[tuple[list[int], list[bool]]],
    groups: list[str],
    seed: int = 1337,
    val_ratio: float = 0.05,
    test_ratio: float = 0.05,
):
    """Split conversations by group ID so duplicates or multi-turn rows never leak.

    Refuses to split datasets with fewer than two independent conversation groups.
    """
    if len(examples) != len(groups):
        raise ValueError("examples and groups must have identical length")
    if not examples:
        raise ValueError("Need at least two independent conversation groups for train/validation splitting.")
    buckets: dict[str, list[tuple[list[int], list[bool]]]] = defaultdict(list)
    for example, group in zip(examples, groups):
        buckets[group].append(example)

    group_keys = list(buckets.keys())
    if len(group_keys) < 2:
        raise ValueError(
            "Need at least two independent conversation groups for train/validation splitting "
            f"without data leakage; found {len(group_keys)}. Add distinct conversation_id values "
            "or unique conversations."
        )
    rng = random.Random(seed)
    rng.shuffle(group_keys)

    if len(group_keys) >= 3:
        n = len(group_keys)
        n_val = max(1, int(round(n * val_ratio)))
        n_test = max(1, int(round(n * test_ratio)))
        while n - n_val - n_test < 1:
            if n_test > 1:
                n_test -= 1
            elif n_val > 1:
                n_val -= 1
            else:
                break
        train_keys = group_keys[:n - n_val - n_test]
        val_keys = group_keys[n - n_val - n_test:n - n_test]
        test_keys = group_keys[n - n_test:]
    else:
        train_keys, val_keys, test_keys = [group_keys[0]], [group_keys[1]], []

    def flatten(keys):
        rows = []
        for key in keys:
            rows.extend(buckets[key])
        return rows

    split_name = "grouped-90-5-5" if test_keys else "grouped-train-val-only"
    return flatten(train_keys), flatten(val_keys), flatten(test_keys), split_name


def slice_window(
    tokens: list[int],
    mask: list[bool],
    block_size: int,
    rng: random.Random | None = None,
    *,
    user_token_id: int | None = None,
) -> tuple[list[int], list[int]]:
    """Select an (input, label) window with assistant-only supervision.

    Conversations that fit inside block_size + 1 always start at 0 so the full
    user prompt context is preserved. For overlong inputs passed directly,
    prefers starting at the nearest preceding <|user|> turn so the supervised
    assistant tokens remain conditioned on their question.
    """
    max_len = block_size + 1
    if len(tokens) <= max_len:
        start = 0
    else:
        candidates = [i for i in range(len(tokens) - 1) if mask[i + 1]]
        if not candidates:
            raise ValueError("Example has no supervised assistant tokens.")
        anchor = rng.choice(candidates) if rng is not None else candidates[-1]
        max_start = len(tokens) - max_len
        if anchor < max_len - 1:
            start = 0
        elif user_token_id is not None:
            user_positions = [i for i in range(anchor + 1) if tokens[i] == user_token_id]
            fitting_users = [pos for pos in user_positions if (anchor + 1) - pos <= max_len - 1]
            if fitting_users:
                start = min(fitting_users[-1], max_start)
            else:
                raise ValueError(
                    "Overlong example cannot fit both its preceding <|user|> turn and supervised token "
                    f"inside block_size={block_size}. Use load_examples() for turn-aligned fitting."
                )
        else:
            start = max(0, min(anchor - block_size // 2, max_start))

    end = min(start + max_len, len(tokens))
    x = tokens[start:end - 1]
    y = tokens[start + 1:end]
    target_mask = mask[start + 1:end]
    labels = [token if enabled else -100 for token, enabled in zip(y, target_mask)]
    return x, labels


def collate_windows(
    windows: list[tuple[list[int], list[int]]],
    pad_id: int,
    device: torch.device,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Right-pad a batch of (input_ids, labels) windows.

    With causal attention, right-padding does not affect non-pad token logits
    because earlier positions cannot attend to future pads, and pad targets
    are masked with -100.
    """
    max_len = max(len(x) for x, _ in windows)
    xb = torch.full((len(windows), max_len), pad_id, dtype=torch.long)
    yb = torch.full((len(windows), max_len), -100, dtype=torch.long)
    for idx, (x, y) in enumerate(windows):
        xb[idx, :len(x)] = torch.tensor(x, dtype=torch.long)
        yb[idx, :len(y)] = torch.tensor(y, dtype=torch.long)
    non_blocking = device.type == "cuda"
    return xb.to(device, non_blocking=non_blocking), yb.to(device, non_blocking=non_blocking)


@torch.no_grad()
def evaluate_dataset(
    model: FCT14,
    source: list[tuple[list[int], list[bool]]],
    pad_id: int,
    batch_size: int,
    device: torch.device,
    amp_dtype: torch.dtype | None = None,
    *,
    user_token_id: int | None = None,
) -> float:
    """Deterministically compute token-weighted assistant cross-entropy over source."""
    if not source:
        return float("nan")
    was_training = model.training
    model.eval()
    total_nll = 0.0
    total_tokens = 0
    block_size = model.config["block_size"]
    ctx = contextlib.nullcontext() if amp_dtype is None else torch.amp.autocast(
        device_type=device.type, dtype=amp_dtype
    )
    try:
        for offset in range(0, len(source), batch_size):
            chunk = source[offset:offset + batch_size]
            windows = [
                slice_window(tokens, mask, block_size, rng=None, user_token_id=user_token_id)
                for tokens, mask in chunk
            ]
            x, y = collate_windows(windows, pad_id, device)
            with ctx:
                logits, _ = model(x)
                nll = F.cross_entropy(
                    logits.reshape(-1, logits.size(-1)),
                    y.reshape(-1),
                    ignore_index=-100,
                    reduction="sum",
                )
            active = int((y != -100).sum().item())
            if active > 0:
                total_nll += float(nll.item())
                total_tokens += active
    finally:
        model.train(was_training)
    if total_tokens == 0:
        return float("nan")
    return total_nll / total_tokens


def main():
    a = parse_args()
    if min(a.steps, a.batch_size, a.eval_interval, a.gradient_accumulation) < 1:
        raise SystemExit("steps, batch-size, eval-interval and gradient-accumulation must be positive")
    if a.learning_rate <= 0 or a.weight_decay < 0 or a.max_grad_norm <= 0:
        raise SystemExit("learning-rate and max-grad-norm must be positive; weight-decay must be non-negative")
    if a.warmup_steps < 0 or a.warmup_steps >= a.steps:
        raise SystemExit("warmup-steps must be non-negative and smaller than steps")
    if not 0.0 <= a.min_learning_rate_ratio <= 1.0:
        raise SystemExit("min-learning-rate-ratio must be between 0 and 1")
    if a.patience < 0:
        raise SystemExit("patience must be non-negative")

    random.seed(a.seed)
    torch.manual_seed(a.seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(a.seed)
    batch_rng = random.Random(a.seed)

    tokenizer_path = Path(a.tokenizer)
    tokenizer = load_tokenizer(str(tokenizer_path))
    tok_sha256 = tokenizer_fingerprint(tokenizer_path)

    checkpoint_path = Path(a.checkpoint)
    if not checkpoint_path.is_file():
        raise SystemExit(f"Checkpoint file not found: {checkpoint_path}")
    parent_sha256 = hashlib.sha256(checkpoint_path.read_bytes()).hexdigest()
    checkpoint = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    if checkpoint.get("architecture") != FCT14.architecture:
        raise ValueError("Checkpoint is not an FCT 1.4 checkpoint.")
    special_tokens = verify_tokenizer_matches_checkpoint(
        tokenizer, tokenizer_path, checkpoint, warn_fn=print
    )
    pad_id = special_tokens["<|pad|>"]
    user_token_id = special_tokens["<|user|>"]

    data_path = Path(a.data)
    if not data_path.is_file():
        raise SystemExit(f"Data file not found: {data_path}")
    data_sha256 = hashlib.sha256(data_path.read_bytes()).hexdigest()

    examples, groups, data_fitting_stats = load_examples(
        data_path,
        tokenizer,
        checkpoint["model_config"]["block_size"],
        return_groups=True,
        return_stats=True,
    )
    train_data, val_data, test_data, split_name = split_grouped_examples(
        examples, groups, seed=a.seed
    )

    device = device_for(a.device)
    amp_dtype = resolve_amp_dtype(a.precision, device)
    use_scaler = device.type == "cuda" and amp_dtype == torch.float16

    model = FCT14(**checkpoint["model_config"]).to(device)
    model.load_state_dict(checkpoint["model_state"], strict=True)
    param_groups = build_optimizer_param_groups(model, a.weight_decay)
    optimizer = torch.optim.AdamW(param_groups, lr=a.learning_rate, betas=(0.9, 0.95))
    scaler = torch.amp.GradScaler("cuda", enabled=use_scaler) if device.type == "cuda" else None

    def autocast_context():
        if amp_dtype is None:
            return contextlib.nullcontext()
        return torch.amp.autocast(device_type=device.type, dtype=amp_dtype)

    def make_batch(source):
        block_size = model.config["block_size"]
        windows = []
        for _ in range(a.batch_size):
            tokens, mask = batch_rng.choice(source)
            windows.append(
                slice_window(tokens, mask, block_size, rng=batch_rng, user_token_id=user_token_id)
            )
        return collate_windows(windows, pad_id, device)

    output = Path(a.out)
    output.parent.mkdir(parents=True, exist_ok=True)
    history_path = output.with_name(f"{output.stem}-history.jsonl")
    summary_path = output.with_name(f"{output.stem}-summary.json")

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
        "patience": a.patience,
        "precision": a.precision,
        "seed": a.seed,
    }

    print(
        f"FCT {MODEL_VERSION} | device={device} | precision={a.precision} | "
        f"split={split_name} ({len(train_data)} train, {len(val_data)} val, {len(test_data)} test)"
    )

    best = math.inf
    evals_without_improvement = 0
    consecutive_nonfinite = 0
    supervised_tokens_seen = 0
    stopped_early = False
    last_step = 0
    start_time = time.monotonic()
    optimizer.zero_grad(set_to_none=True)

    with history_path.open("w", encoding="utf-8") as history_file:
        for step in range(1, a.steps + 1):
            model.train()
            total_loss = 0.0
            for _ in range(a.gradient_accumulation):
                x, y = make_batch(train_data)
                supervised_tokens_seen += int((y != -100).sum().item())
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
            last_step = step

            if not math.isfinite(total_loss) or not math.isfinite(grad_norm):
                consecutive_nonfinite += 1
                print(f"WARNING: non-finite fine-tuning metrics at step {step} (loss={total_loss}, grad_norm={grad_norm})")
                if consecutive_nonfinite >= 3:
                    raise RuntimeError("Aborting fine-tuning after 3 consecutive non-finite steps.")
            else:
                consecutive_nonfinite = 0

            if step == 1 or step % a.eval_interval == 0 or step == a.steps:
                val_loss = evaluate_dataset(
                    model, val_data, pad_id, a.batch_size, device, amp_dtype, user_token_id=user_token_id
                )
                val_ppl = safe_perplexity(val_loss)
                elapsed = max(1e-6, time.monotonic() - start_time)
                print(
                    f"step {step:>6}/{a.steps} train={total_loss:.4f} val={val_loss:.4f} "
                    f"ppl={val_ppl:.2f} lr={current_lr:.2e} gnorm={grad_norm:.3f}"
                )
                history_file.write(json.dumps({
                    "step": step,
                    "train_loss": total_loss,
                    "val_loss": val_loss,
                    "val_perplexity": val_ppl if math.isfinite(val_ppl) else None,
                    "lr": current_lr,
                    "grad_norm": grad_norm if math.isfinite(grad_norm) else None,
                    "supervised_tokens_seen": supervised_tokens_seen,
                    "elapsed_s": round(elapsed, 3),
                }) + "\n")
                history_file.flush()

                if math.isfinite(val_loss) and val_loss < best:
                    best = val_loss
                    evals_without_improvement = 0
                    save_checkpoint_atomic({
                        "model_state": model.state_dict(),
                        "model_config": model.config,
                        "architecture": FCT14.architecture,
                        "model_version": MODEL_VERSION,
                        "tokenizer": TOKENIZER_FORMAT,
                        "tokenizer_path": str(tokenizer_path),
                        "tokenizer_vocab_size": tokenizer.get_vocab_size(),
                        "tokenizer_sha256": tok_sha256,
                        "tokenizer_special_tokens": special_tokens,
                        "training_objective": "assistant-only-supervised-finetuning",
                        "validation_loss": best,
                        "validation_perplexity": safe_perplexity(best),
                        "step": step,
                        "supervised_tokens_seen": supervised_tokens_seen,
                        "data_sha256": data_sha256,
                        "data_split": split_name,
                        "parent_checkpoint_sha256": parent_sha256,
                        "parent_checkpoint_step": checkpoint.get("step"),
                        "seed": a.seed,
                        "training_config": training_config,
                    }, output)
                else:
                    evals_without_improvement += 1

                if a.patience > 0 and evals_without_improvement >= a.patience:
                    print(f"Early stopping at step {step} after {evals_without_improvement} evals without improvement.")
                    stopped_early = True
                    break

    if not output.is_file():
        raise RuntimeError("Fine-tuning did not produce a finite validation checkpoint.")

    best_checkpoint = torch.load(output, map_location=device, weights_only=True)
    model.load_state_dict(best_checkpoint["model_state"], strict=True)
    test_loss = evaluate_dataset(
        model, test_data, pad_id, a.batch_size, device, amp_dtype, user_token_id=user_token_id
    )
    summary = {
        "version": MODEL_VERSION,
        "architecture": FCT14.architecture,
        "best_validation_loss": best,
        "best_validation_perplexity": safe_perplexity(best),
        "held_out_test_loss": test_loss if math.isfinite(test_loss) else None,
        "held_out_test_perplexity": safe_perplexity(test_loss) if math.isfinite(test_loss) else None,
        "best_step": best_checkpoint["step"],
        "last_step": last_step,
        "stopped_early": stopped_early,
        "supervised_tokens_seen": supervised_tokens_seen,
        "train_conversations": len(train_data),
        "validation_conversations": len(val_data),
        "test_conversations": len(test_data),
        "data_split": split_name,
        "data_fitting_stats": data_fitting_stats,
        "data_sha256": data_sha256,
        "parent_checkpoint": str(checkpoint_path),
        "parent_checkpoint_sha256": parent_sha256,
        "parent_checkpoint_step": checkpoint.get("step"),
        "tokenizer": str(tokenizer_path),
        "tokenizer_vocab_size": tokenizer.get_vocab_size(),
        "tokenizer_sha256": tok_sha256,
        "tokenizer_special_tokens": special_tokens,
        "output": str(output),
        "training_config": training_config,
    }
    save_json_atomic(summary, summary_path)
    print(f"Best validation loss: {best:.4f} (ppl={safe_perplexity(best):.2f})")
    if math.isfinite(test_loss):
        print(f"Held-out test loss: {test_loss:.4f} (ppl={safe_perplexity(test_loss):.2f})")


if __name__ == "__main__":
    main()
