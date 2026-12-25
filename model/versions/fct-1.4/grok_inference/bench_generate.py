"""FCT 1.4 external inference benchmark. Does not modify model.py.

Run from this directory:

    python bench_generate.py

Greedy argmax only. The incremental cache matches stock while the sequence
fits in block_size. Once the window slides, stock recomputes the crop, so
slicing old K/V is not equivalent. The timed cache rebuilds on a slide and
includes the last sampled token in the byte count.

Decode uses is_causal=False for a single new query. Prefill uses is_causal=True.
"""
from __future__ import annotations

import statistics
import sys
import time
from pathlib import Path

import torch
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model import FCT14


def rope_one(x: torch.Tensor, pos: torch.Tensor) -> torch.Tensor:
    dim = x.size(-1)
    inv = 1.0 / (10000 ** (torch.arange(0, dim, 2, device=x.device).float() / dim))
    ang = torch.outer(pos.float(), inv)
    ang = torch.cat((ang, ang), dim=-1)
    cos = ang.cos()[None, None].to(x.dtype)
    sin = ang.sin()[None, None].to(x.dtype)
    a, b = x.chunk(2, dim=-1)
    return x * cos + torch.cat((-b, a), dim=-1) * sin


@torch.no_grad()
def generate_stock(model, ids, n):
    model.eval()
    ids = ids.clone()
    for _ in range(n):
        ctx = ids[:, -model.config["block_size"] :]
        logits, _ = model(ctx)
        ids = torch.cat((ids, torch.argmax(logits[:, -1], dim=-1, keepdim=True)), dim=1)
    return ids


@torch.no_grad()
def _prefill(model, ids):
    b, t = ids.shape
    x = model.token_embedding(ids)
    caches = []
    pos = torch.arange(t, device=ids.device)
    for layer in model.layers:
        h = layer.attn_norm(x)
        a = layer.attn
        q = a.q_proj(h).view(b, t, a.num_heads, a.head_dim).transpose(1, 2)
        k = a.k_proj(h).view(b, t, a.num_kv_heads, a.head_dim).transpose(1, 2)
        v = a.v_proj(h).view(b, t, a.num_kv_heads, a.head_dim).transpose(1, 2)
        q, k = rope_one(q, pos), rope_one(k, pos)
        caches.append((k, v))
        reps = a.num_heads // a.num_kv_heads
        y = F.scaled_dot_product_attention(
            q, k.repeat_interleave(reps, 1), v.repeat_interleave(reps, 1), is_causal=True
        )
        y = a.out_proj(y.transpose(1, 2).contiguous().view(b, t, -1))
        x = x + layer.dropout(y)
        x = x + layer.dropout(layer.ffn(layer.ffn_norm(x)))
    return caches, model.lm_head(model.norm(x))[:, -1]


@torch.no_grad()
def generate_cached(model, ids, n, rebuild_on_slide=True):
    """KV cache that includes every sampled token.

    rebuild_on_slide=False keeps a truncated post-RoPE cache. That disagrees
    with stock once the block crops. It exists so the mismatch is measurable.
    """
    model.eval()
    ids = ids.clone()
    block = model.config["block_size"]
    if ids.size(1) > block:
        ids = ids[:, -block:]
    caches, scores = _prefill(model, ids)
    b = ids.size(0)
    for _ in range(n):
        nxt = torch.argmax(scores, dim=-1, keepdim=True)
        ids = torch.cat((ids, nxt), dim=1)
        if rebuild_on_slide and (ids.size(1) > block or caches[0][0].size(2) + 1 > block):
            caches, scores = _prefill(model, ids[:, -block:])
            continue
        x = model.token_embedding(nxt)
        new = []
        for li, layer in enumerate(model.layers):
            h = layer.attn_norm(x)
            a = layer.attn
            q = a.q_proj(h).view(b, 1, a.num_heads, a.head_dim).transpose(1, 2)
            k = a.k_proj(h).view(b, 1, a.num_kv_heads, a.head_dim).transpose(1, 2)
            v = a.v_proj(h).view(b, 1, a.num_kv_heads, a.head_dim).transpose(1, 2)
            t_pos = min(block, caches[li][0].size(2) + 1) - 1
            pos = torch.tensor([t_pos], device=ids.device)
            q, k = rope_one(q, pos), rope_one(k, pos)
            k = torch.cat((caches[li][0], k), dim=2)
            v = torch.cat((caches[li][1], v), dim=2)
            if not rebuild_on_slide:
                k, v = k[:, :, -block:], v[:, :, -block:]
            new.append((k, v))
            reps = a.num_heads // a.num_kv_heads
            y = F.scaled_dot_product_attention(
                q, k.repeat_interleave(reps, 1), v.repeat_interleave(reps, 1), is_causal=False
            )
            y = a.out_proj(y.transpose(1, 2).contiguous().view(b, 1, -1))
            x = x + layer.dropout(y)
            x = x + layer.dropout(layer.ffn(layer.ffn_norm(x)))
        caches = new
        scores = model.lm_head(model.norm(x))[:, -1]
    nbytes = sum(k.numel() * k.element_size() + v.numel() * v.element_size() for k, v in caches)
    return ids, nbytes, caches[0][0].size(2)


def _median_times(fn, reps):
    samples = []
    for _ in range(reps):
        start = time.perf_counter()
        fn()
        samples.append(time.perf_counter() - start)
    return statistics.median(samples), samples


def bench(name, model, prompt_len, nnew, reps):
    torch.manual_seed(0)
    prompt = torch.randint(0, model.config["vocab_size"], (1, prompt_len))
    stock_ids = generate_stock(model, prompt, nnew)
    cached_ids, nbytes, window = generate_cached(model, prompt, nnew, True)
    if not torch.equal(stock_ids, cached_ids):
        raise SystemExit(f"{name}: rebuild cache diverged")
    generate_stock(model, prompt, 1)
    generate_cached(model, prompt, 1, True)
    stock_med, stock_runs = _median_times(lambda: generate_stock(model, prompt, nnew), reps)
    cache_med, cache_runs = _median_times(lambda: generate_cached(model, prompt, nnew, True), reps)
    print(
        f"{name} match=True window={window} kv_bytes={nbytes} "
        f"stock_median={stock_med:.4f} cache_median={cache_med:.4f} "
        f"speedup={stock_med / cache_med:.3f} stock={ [round(x, 4) for x in stock_runs] } "
        f"cache={ [round(x, 4) for x in cache_runs] }"
    )


def rollover_slice_check():
    torch.manual_seed(0)
    model = FCT14(128, 32, 64, 4, 4, 2, 128, 0.0).eval()
    prompt = torch.randint(0, 128, (1, 24))
    stock_ids = generate_stock(model, prompt, 20)
    sliced, _, _ = generate_cached(model, prompt, 20, rebuild_on_slide=False)
    rebuilt, _, _ = generate_cached(model, prompt, 20, rebuild_on_slide=True)
    if not torch.equal(stock_ids, rebuilt):
        raise SystemExit("rebuild-on-slide failed the tiny rollover check")
    mismatch = (stock_ids[0] != sliced[0]).nonzero()
    if len(mismatch) == 0:
        raise SystemExit("truncated cache unexpectedly matched across a slide")
    print(f"rollover_slice first_mismatch_index={int(mismatch[0])} rebuild_match=True")


if __name__ == "__main__":
    print(f"torch={torch.__version__} cuda={torch.cuda.is_available()}")
    rollover_slice_check()
    shape = dict(
        vocab_size=16000, block_size=1024, dim=256, num_layers=6,
        num_heads=8, num_kv_heads=2, hidden_dim=768, dropout=0.0,
    )
    model = FCT14(**shape).eval()
    print("params", sum(p.numel() for p in model.parameters()))
    bench("p128_n16", model, 128, 16, 5)
    bench("p512_n8", model, 512, 8, 5)
    bench("p1024_n4", model, 1024, 4, 5)
    rolled = FCT14(16000, 128, 256, 6, 8, 2, 768, 0.0).eval()
    bench("rollover_block128_p96_n64", rolled, 96, 64, 3)
