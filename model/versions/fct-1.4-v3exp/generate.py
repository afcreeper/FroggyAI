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

REPO_ROOT = HERE.parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.append(str(REPO_ROOT))

from model import FCTV3Exp, FCTV3ExpConfig  # noqa: E402
from search_engine import (  # noqa: E402
    DEFAULT_DB_PATH,
    CustomSearchEngine,
    extract_search_command,
    format_search_context,
    should_search_web,
)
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
    p.add_argument("--web-search", choices=["off", "auto", "always"], default="off", help="Enable FroggyAI custom web search")
    p.add_argument("--search-db", default=str(DEFAULT_DB_PATH), help="SQLite BM25 local index path")
    p.add_argument("--max-sources", type=int, default=3)
    p.add_argument("--enrich-search", action="store_true", help="Fetch top result pages for BM25 passage extraction")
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


def _decode_reply(
    model: FCTV3Exp,
    tokenizer,
    token_ids: list[int],
    *,
    eos_id: int,
    max_new_tokens: int,
    temperature: float,
    top_k: int,
    top_p: float,
    device: torch.device,
) -> str:
    max_ctx = max(1, model.config.max_seq_len - max_new_tokens)
    if len(token_ids) > max_ctx:
        token_ids = token_ids[:1] + token_ids[-(max_ctx - 1):]
    ids = torch.tensor([token_ids], device=device)
    out = model.generate(
        ids,
        max_new_tokens=max_new_tokens,
        temperature=temperature,
        top_k=top_k,
        top_p=top_p,
        eos_token_id=eos_id,
        use_cache=True,
    )
    new_tokens = out[0, ids.size(1):].tolist()
    if eos_id in new_tokens:
        new_tokens = new_tokens[:new_tokens.index(eos_id)]
    return tokenizer.decode(new_tokens, skip_special_tokens=True).strip()


def _generate_with_optional_search(
    model: FCTV3Exp,
    tokenizer,
    special: dict[str, int],
    messages: list[tuple[str, str]],
    *,
    search_engine: CustomSearchEngine | None,
    web_search_mode: str,
    max_sources: int,
    enrich_search: bool,
    max_new_tokens: int,
    temperature: float,
    top_k: int,
    top_p: float,
    device: torch.device,
) -> tuple[str, list]:
    bos_id = special["<|bos|>"]
    eos_id = special["<|eos|>"]
    user_id = special["<|user|>"]
    asst_id = special["<|assistant|>"]
    latest_user = next((c for r, c in reversed(messages) if r == "user"), "")
    sources = []

    def build_tokens(extra_context: str = "") -> list[int]:
        toks = [bos_id]
        for idx, (role, content) in enumerate(messages):
            toks.append(user_id if role == "user" else asst_id)
            if role == "user" and idx == len(messages) - 1 and extra_context:
                content = f"{extra_context}\nQ: {content}"
            toks.extend(tokenizer.encode(content, add_special_tokens=False).ids)
            if role == "assistant":
                toks.append(eos_id)
        toks.append(asst_id)
        return toks

    extra_ctx = ""
    if search_engine is not None and web_search_mode != "off":
        if web_search_mode == "always" or should_search_web(latest_user):
            resp = search_engine.search(latest_user, limit=max_sources, enrich=enrich_search)
            if resp.results:
                sources = resp.results
                extra_ctx = format_search_context(resp.results, max_chars=260, compact=True)

    reply = _decode_reply(
        model,
        tokenizer,
        build_tokens(extra_ctx),
        eos_id=eos_id,
        max_new_tokens=max_new_tokens,
        temperature=temperature,
        top_k=top_k,
        top_p=top_p,
        device=device,
    )

    if search_engine is not None and web_search_mode != "off" and not sources:
        search_query = extract_search_command(reply)
        if search_query:
            resp = search_engine.search(search_query, limit=max_sources, enrich=enrich_search)
            if resp.results:
                sources = resp.results
                ctx = format_search_context(resp.results, max_chars=260, compact=True)
                reply = _decode_reply(
                    model,
                    tokenizer,
                    build_tokens(ctx),
                    eos_id=eos_id,
                    max_new_tokens=max_new_tokens,
                    temperature=temperature,
                    top_k=top_k,
                    top_p=top_p,
                    device=device,
                )
    return reply, sources


def main():
    a = parse_args()
    device = choose_device(a.device)
    model, tokenizer, special = load_model_and_tokenizer(a.checkpoint, a.tokenizer, device)
    bos_id = special["<|bos|>"]
    eos_id = special["<|eos|>"]
    search_engine = CustomSearchEngine(db_path=a.search_db) if a.web_search != "off" else None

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
        if a.web_search != "off":
            reply, sources = _generate_with_optional_search(
                model,
                tokenizer,
                special,
                [("user", a.prompt)],
                search_engine=search_engine,
                web_search_mode=a.web_search,
                max_sources=a.max_sources,
                enrich_search=a.enrich_search,
                max_new_tokens=a.max_new_tokens,
                temperature=a.temperature,
                top_k=a.top_k,
                top_p=a.top_p,
                device=device,
            )
            print(reply)
            if sources:
                print("\nSources:")
                for idx, src in enumerate(sources, start=1):
                    print(f"  [{idx}] {src.title} — {src.url}")
            return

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
            reply, sources = _generate_with_optional_search(
                model,
                tokenizer,
                special,
                messages,
                search_engine=search_engine,
                web_search_mode=a.web_search,
                max_sources=a.max_sources,
                enrich_search=a.enrich_search,
                max_new_tokens=a.max_new_tokens,
                temperature=a.temperature,
                top_k=a.top_k,
                top_p=a.top_p,
                device=device,
            )
            print(f"FCT: {reply}")
            if sources:
                for idx, src in enumerate(sources, start=1):
                    print(f"  [{idx}] {src.title} — {src.url}")
            messages.append(("assistant", reply))
        return

    raise SystemExit("Pass one of --prompt, --input-file, or --interactive.")


if __name__ == "__main__":
    main()
