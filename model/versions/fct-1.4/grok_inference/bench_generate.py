"""Compare FCT 1.4 stock generation with an external KV-cache prototype.

Does not modify model.py. Run from this directory:

    python bench_generate.py

The prototype is a measurement tool. It is not the production decoder.
On the PyTorch build used to develop this file, scaled_dot_product_attention
with is_causal=True is wrong when the query length is 1 and the key length is
longer. Decode steps therefore pass is_causal=False. Prefill keeps the causal
mask because query and key lengths match.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import torch
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model import FCT14


def _rope(q: torch.Tensor, k: torch.Tensor, pos: torch.Tensor):
    dim = q.size(-1)
    inv = 1.0 / (10000 ** (torch.arange(0, dim, 2, device=q.device).float() / dim))
    ang = torch.outer(pos.float(), inv)
    ang = torch.cat((ang, ang), dim=-1)
    cos = ang.cos()[None, None, :, :].to(q.dtype)
    sin = ang.sin()[None, None, :, :].to(q.dtype)

    def rot(x):
        a, b = x.chunk(2, dim=-1)
        return x * cos + torch.cat((-b, a), dim=-1) * sin

    return rot(q), rot(k)


@torch.no_grad()
def generate_stock(model: FCT14, input_ids: torch.Tensor, max_new_tokens: int) -> torch.Tensor:
    """Greedy argmax using the unchanged FCT14.forward path."""
    model.eval()
    ids = input_ids
    for _ in range(max_new_tokens):
        ctx = ids[:, -model.config["block_size"] :]
        logits, _ = model(ctx)
        nxt = torch.argmax(logits[:, -1, :], dim=-1, keepdim=True)
        ids = torch.cat((ids, nxt), dim=1)
    return ids


@torch.no_grad()
def generate_cached(model: FCT14, input_ids: torch.Tensor, max_new_tokens: int):
    """External KV cache. Reads existing weights; stores nothing on the module."""
    model.eval()
    ids = input_ids
    b, t = ids.shape
    x = model.token_embedding(ids)
    caches = []
    pos = torch.arange(t, device=ids.device)
    for layer in model.layers:
        h = layer.attn_norm(x)
        attn = layer.attn
        q = attn.q_proj(h).view(b, t, attn.num_heads, attn.head_dim).transpose(1, 2)
        k = attn.k_proj(h).view(b, t, attn.num_kv_heads, attn.head_dim).transpose(1, 2)
        v = attn.v_proj(h).view(b, t, attn.num_kv_heads, attn.head_dim).transpose(1, 2)
        q, k = _rope(q, k, pos)
        caches.append((k, v))
        reps = attn.num_heads // attn.num_kv_heads
        y = F.scaled_dot_product_attention(
            q, k.repeat_interleave(reps, 1), v.repeat_interleave(reps, 1), is_causal=True
        )
        y = attn.out_proj(y.transpose(1, 2).contiguous().view(b, t, -1))
        x = x + layer.dropout(y)
        x = x + layer.dropout(layer.ffn(layer.ffn_norm(x)))
    scores = model.lm_head(model.norm(x))[:, -1, :]
    for step in range(max_new_tokens):
        nxt = torch.argmax(scores, dim=-1, keepdim=True)
        ids = torch.cat((ids, nxt), dim=1)
        if step == max_new_tokens - 1:
            break
        x = model.token_embedding(nxt)
        pos = torch.tensor([ids.size(1) - 1], device=ids.device)
        for li, layer in enumerate(model.layers):
            h = layer.attn_norm(x)
            attn = layer.attn
            q = attn.q_proj(h).view(b, 1, attn.num_heads, attn.head_dim).transpose(1, 2)
            k = attn.k_proj(h).view(b, 1, attn.num_kv_heads, attn.head_dim).transpose(1, 2)
            v = attn.v_proj(h).view(b, 1, attn.num_kv_heads, attn.head_dim).transpose(1, 2)
            q, k = _rope(q, k, pos)
            pk, pv = caches[li]
            k = torch.cat((pk, k), dim=2)
            v = torch.cat((pv, v), dim=2)
            caches[li] = (k, v)
            reps = attn.num_heads // attn.num_kv_heads
            y = F.scaled_dot_product_attention(
                q,
                k.repeat_interleave(reps, 1),
                v.repeat_interleave(reps, 1),
                is_causal=False,
            )
            y = attn.out_proj(y.transpose(1, 2).contiguous().view(b, 1, -1))
            x = x + layer.dropout(y)
            x = x + layer.dropout(layer.ffn(layer.ffn_norm(x)))
        scores = model.lm_head(model.norm(x))[:, -1, :]
    cache_bytes = 0
    for k, v in caches:
        cache_bytes += k.numel() * k.element_size() + v.numel() * v.element_size()
    return ids, cache_bytes


def _time(fn) -> float:
    start = time.perf_counter()
    fn()
    return time.perf_counter() - start


def measure(name: str, new_tokens: int, **config) -> None:
    torch.manual_seed(0)
    model = FCT14(**config).eval()
    prompt = torch.randint(0, config["vocab_size"], (1, 48))
    stock_ids = generate_stock(model, prompt.clone(), new_tokens)
    cached_ids, _ = generate_cached(model, prompt.clone(), new_tokens)
    if not torch.equal(stock_ids, cached_ids):
        raise SystemExit(f"{name}: cached tokens diverged from stock greedy decode")
    generate_stock(model, prompt.clone(), 2)
    generate_cached(model, prompt.clone(), 2)
    stock_s = _time(lambda: generate_stock(model, prompt.clone(), new_tokens))
    cache_s, cache_bytes = 0.0, 0

    def run_cache():
        nonlocal cache_bytes
        _, cache_bytes = generate_cached(model, prompt.clone(), new_tokens)

    cache_s = _time(run_cache)
    params = sum(p.numel() for p in model.parameters())
    print(
        f"{name} params={params} new_tokens={new_tokens} match=True "
        f"stock_s={stock_s:.4f} cache_s={cache_s:.4f} "
        f"stock_tok_s={new_tokens / stock_s:.2f} cache_tok_s={new_tokens / cache_s:.2f} "
        f"speedup={stock_s / cache_s:.3f} kv_cache_bytes={cache_bytes}"
    )


if __name__ == "__main__":
    print(f"torch={torch.__version__} cuda={torch.cuda.is_available()}")
    measure(
        "tiny",
        32,
        vocab_size=128,
        block_size=256,
        dim=64,
        num_layers=4,
        num_heads=4,
        num_kv_heads=2,
        hidden_dim=128,
        dropout=0.0,
    )
    measure(
        "fct14-shape-vocab4096",
        32,
        vocab_size=4096,
        block_size=1024,
        dim=256,
        num_layers=6,
        num_heads=8,
        num_kv_heads=2,
        hidden_dim=768,
        dropout=0.0,
    )
