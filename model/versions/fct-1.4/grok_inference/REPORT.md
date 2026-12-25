# [Grok] FCT 1.4 inference investigation — follow-up measurements

AI: Grok (xAI). Branch: `fct/grok-inference`. `model.py` was not modified.

These numbers replace the earlier single-run vocab-4096 figures in this report. They are CPU microbenchmarks of random weights, not GPU or production serving results, and not quality scores.

## Setup

- torch 2.14.1+cpu, CUDA unavailable, batch 1, greedy argmax, dropout 0.
- FCT 1.4 default shape: dim 256, 6 layers, 8 query heads, 2 KV heads, SwiGLU width 768, **vocab 16,000**, block 1024 unless noted.
- Parameter count at that shape: 8,621,312.
- Five repetitions after one warmup, except the rollover timing case which used three. The reported time is the median. Every run is listed.
- The cache stores post-RoPE K and V. Decode uses `is_causal=False` for a query of length 1. Prefill uses `is_causal=True` because query and key lengths match.
- The cache includes the last sampled token. Bytes are

  `layers * 2 * batch * window * kv_heads * head_dim * 4`

  with `head_dim = 32`. `window` is the tokens still cached, capped at `block_size`.

## Token equivalence inside the block

While `prompt + new tokens <= block_size`, the incremental cache matched stock `forward` on every token.

| Case | New tokens | Match | Cached window | KV bytes | Median stock | Median cache | Median speedup | Stock runs (s) | Cache runs (s) |
|---|---:|---|---:|---:|---:|---:|---:|---|---|
| prompt 128 | 16 | yes | 144 | 442,368 | 0.2900 s | 0.0757 s | 3.83x | 0.2884, 0.2900, 0.2953, 0.2899, 0.3029 | 0.1232, 0.0752, 0.0757, 0.0757, 0.0752 |
| prompt 512 | 8 | yes | 520 | 1,597,440 | 0.5058 s | 0.1054 s | 4.80x | 0.5156, 0.5058, 0.5018, 0.5404, 0.4895 | 0.1019, 0.1087, 0.1076, 0.1054, 0.1029 |
| prompt 1024 | 4 | yes | 1024 | 3,145,728 | 0.5479 s | 0.6929 s | 0.79x | 0.5421, 0.5505, 0.5479, 0.5464, 0.5496 | 0.6909, 0.6929, 0.6896, 0.6965, 0.7012 |

Prompt 1024 is already the block. Every added token slides the window. A compatible cache cannot keep the old K/V, so this prototype rebuilds the whole window. That path was slower than stock `forward` (0.79x). The first cache run at prompt 128 was also slower than the later runs (0.123 s vs ~0.076 s); the median ignores that warmup-like outlier. Do not quote the 3.83x or 4.80x figures for a full 1024-token context.

## Context-window rollover

Stock generation crops to `block_size` and runs RoPE on that crop starting at position 0. Hidden states are recomputed. Dropping the oldest cached K/V does **not** reproduce that, because those keys were built while the dropped token was still visible.

Measured divergence, tiny model, vocab 128, dim 64, 4 layers, block 32, prompt 24, 20 new tokens, seed 0:

- Slice-the-cache: first mismatched index **34** (generated-token offset 10). Tokens before that happened to match.
- Rebuild-the-window-on-slide: all 20 new tokens matched stock.

Default-shape rollover, vocab 16,000, block 128, prompt 96, 64 new tokens, rebuild-on-slide, 3 reps: tokens matched. Median stock 1.0392 s (1.0117, 1.0392, 1.0589). Median rebuild cache 0.6883 s (0.6873, 0.7030, 0.6883), 1.51x. The cached window was 128 tokens, 393,216 bytes, which includes the latest sampled token and not the dropped prefix. Part of that 1.51x is the growth from 96 to 128 before the cap; after the cap every step is a full recompute.

## What is not claimed

- No GPU measurement.
- No trained checkpoint. Random weights only.
- No sampling path (temperature / top-k). Greedy only.
- Prompt 1024 did not get faster.
- A truncated KV cache is not a correct implementation of today's `generate` once the block slides.

## Recommended sequence

1. Keep incremental cache only for the growing window below `block_size`. Require token equality on every new token.
2. On a slide, recompute the crop. Do not slice post-RoPE keys and expect the same tokens.
3. Do not edit `model.py` until that rule is accepted. A cache that disagrees after 1024 tokens would change the model, not just speed it up.
4. Re-time on a GPU only when one is available. These CPU medians are not a serving forecast.
