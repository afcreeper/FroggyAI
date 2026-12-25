"""Inference CLI for FCT 1.4-V3Exp checkpoints (MLA latent KV cache + YaRN + MoE).

Supports single prompts, batched prompts from a file (using DeepSeek-V3 style
prompt-masked batched generation), and interactive multi-turn chat.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
FCT14_DIR = HERE.parent / "fct-1.4"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(FCT14_DIR) not in sys.path:
    sys.path.append(str(FCT14_DIR))

from model import FCTV3Exp, FCTV3ExpConfig  # noqa: E402
from tokenizer import load_tokenizer, verify_tokenizer_matches_checkpoint  # noqa: E402


def parse_args():
    p = argparse.ArgumentParser(description="Generate text with an FCT 1.4-V3Exp checkpoint.")
    p.add_argument("--checkpoint", required=True)
    p.add_argument("--tokenizer", required=True)
    p.add_argument("--prompt", default=None, help="Single prompt string")
    p.add_argument("--input-file", default=None, help="File with one prompt per line for batched generation")
    p.add_argument("--interactive", action="store_true", help="Interactive multi-turn chat loop")
    p.add_argument("--max-new-tokens", type=int, default=64)
    p.add_argument("--temperature", type=float, default=0.0, help="0.0 uses greedy decoding")
    p.add_argument("--top-k", type=int, default=0)
    p.add_argument("--top-p", type=float, default=1.0)
    p.add_argument("--device", choices=["auto", "cpu", "cuda", "mps"], default="auto")
    return p.parse_args()


def choose_device(name: str) -> torch.device:
    if name == "auto":
        if torch.cuda.is_available():
            return torch.device("cuda")
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return torch.device("mps")
        return torch.device("cpu")
    return torch.device(name)


def load_model_and_tokenizer(ckpt_path: str, tok_path: str, device: torch.device):
    checkpoint = torch.load(ckpt_path, map_location="cpu", weights_only=True)
    if checkpoint.get("architecture") != FCTV3Exp.architecture:
        raise ValueError(f"Expected architecture {FCTV3Exp.architecture!r}, got {checkpoint.get('architecture')!r}")
    tokenizer = load_tokenizer(tok_path)
    special = verify_tokenizer_matches_checkpoint(
        tokenizer, tok_path, checkpoint, warn_fn=lambda msg: print(msg, file=sys.stderr)
    )
    cfg = FCTV3ExpConfig(**checkpoint["model_config"])
    model = FCTV3Exp(cfg).to(device).eval()
    model.load_state_dict(checkpoint["model_state"], strict=True)
    return model, tokenizer, special


def main():
    a = parse_args()
    device = choose_device(a.device)
    model, tokenizer, special = load_model_and_tokenizer(a.checkpoint, a.tokenizer, device)
    bos_id = special["<|bos|>"]
    eos_id = special["<|eos|>"]
    user_id = special["<|user|>"]
    asst_id = special["<|assistant|>"]

    if a.input_file:
        lines = [line.strip() for line in Path(a.input_file).read_text(encoding="utf-8").splitlines() if line.strip()]
        if not lines:
            raise SystemExit("Input file contains no non-empty prompts.")
        encoded = [[bos_id] + tokenizer.encode(line, add_special_tokens=False).ids for line in lines]
        completions = model.generate_batch(
            encoded,
            max_new_tokens=a.max_new_tokens,
            eos_token_id=eos_id,
            temperature=a.temperature,
            top_k=a.top_k,
            top_p=a.top_p,
        )
        for prompt, comp in zip(lines, completions):
            print(f">>> {prompt}\n{tokenizer.decode(comp, skip_special_tokens=True)}\n")
        return

    if a.prompt is not None:
        ids = torch.tensor([[bos_id] + tokenizer.encode(a.prompt, add_special_tokens=False).ids], device=device)
        out = model.generate(
            ids,
            max_new_tokens=a.max_new_tokens,
            temperature=a.temperature,
            top_k=a.top_k,
            top_p=a.top_p,
            eos_token_id=eos_id,
            use_cache=True,
        )
        new_tokens = out[0, ids.size(1):].tolist()
        if eos_id in new_tokens:
            new_tokens = new_tokens[:new_tokens.index(eos_id)]
        print(tokenizer.decode(new_tokens, skip_special_tokens=True))
        return

    if a.interactive:
        messages: list[tuple[str, str]] = []
        print("FCT 1.4-V3Exp interactive chat (type 'exit' or Ctrl+D to quit).")
        while True:
            try:
                user_text = input("You: ").strip()
            except EOFError:
                break
            if not user_text:
                continue
            if user_text.lower() in ("exit", "quit"):
                break
            messages.append(("user", user_text))
            toks = [bos_id]
            for role, content in messages:
                toks.append(user_id if role == "user" else asst_id)
                toks.extend(tokenizer.encode(content, add_special_tokens=False).ids)
                if role == "assistant":
                    toks.append(eos_id)
            toks.append(asst_id)
            max_ctx = max(1, model.config.max_seq_len - a.max_new_tokens)
            if len(toks) > max_ctx:
                toks = [bos_id, user_id] + toks[-(max_ctx - 2):]
            ids = torch.tensor([toks], device=device)
            out = model.generate(
                ids,
                max_new_tokens=a.max_new_tokens,
                temperature=a.temperature,
                top_k=a.top_k,
                top_p=a.top_p,
                eos_token_id=eos_id,
                use_cache=True,
            )
            new_tokens = out[0, ids.size(1):].tolist()
            if eos_id in new_tokens:
                new_tokens = new_tokens[:new_tokens.index(eos_id)]
            reply = tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
            print(f"FCT: {reply}")
            messages.append(("assistant", reply))
        return

    raise SystemExit("Pass one of --prompt, --input-file, or --interactive.")


if __name__ == "__main__":
    main()
