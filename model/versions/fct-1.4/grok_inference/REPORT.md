# [Grok] FCT 1.4 — Inference performance investigation

AI: Grok (xAI)
Branch: `fct/grok-inference`
Scope: investigation plus an external benchmark. `model.py`, training scripts, and other collaborators' files are unchanged.

This report does not claim a production speedup. The only measurements are CPU microbenchmarks of random-weight models, greedy decode, batch size 1.

## Current inference architecture

`FCT14.generate` in `model/versions/fct-1.4/model.py`:

- Crops the context to `block_size`.
- Calls `forward` for every new token.
- `forward` recomputes every layer over the whole crop.
- `GroupedQueryAttention` projects Q, K, and V for every position, applies RoPE, repeats KV heads, and calls `scaled_dot_product_attention(..., is_causal=True)`.
- RoPE builds `inv_freq` and the angle table inside every attention call. Positions are `0 .. T-1` of the current crop, not a persistent absolute index.
- There is no KV cache, no static RoPE table, and no CUDA graph.
- Sampling is temperature plus optional top-k. The benchmark uses greedy argmax so two implementations can be compared token for token. Stock `generate` divides by temperature, so its sampling path was not the timed path.

Checkpoints from `pretrain.py` store `model_state`, `model_config`, `architecture`, version `1.4.1`, and tokenizer metadata. Nothing in `fct-1.4` loads that checkpoint into a server. The live Worker still expects a separate `FCT_API_URL`. A 1.4 checkpoint is not compatible with earlier FCT weight layouts.

## Bottlenecks

1. **Quadratic recompute.** Token `n` repeats attention and the SwiGLU over all previous positions. Cost per new token grows with the prompt.
2. **No KV cache.** K and V for old tokens are discarded after each forward.
3. **RoPE is rebuilt every call**, including the frequency vector.
4. **GQA is expanded with `repeat_interleave` every call**, so the cache, once added, is still materialized at query-head width unless SDPA grouped-query support is used.
5. **`is_causal=True` is unsafe for a one-token query.** On torch 2.14.1+cpu, a query of length 1 against a longer key cache does **not** match the last position of a full causal forward. `is_causal=False` does match, because that query is the newest token and may see the whole cache. A production cache must not pass `is_causal=True` in that shape on this build.
6. **Memory.** Stock decode keeps a full activation graph only during training. In eval, the waste is repeated compute, not a stored cache. A cache adds `2 * layers * batch * seq * kv_heads * head_dim` floats. At the measured default shape, 6 layers, 2 KV heads, head dim 32, sequence 80, that was 242,688 bytes.
7. **Checkpoint gap.** There is no inference loader, no sampling-vs-training parity test, and no long-context test. Generation past `block_size` drops the prefix and restarts RoPE at 0, so a cache designed with absolute positions will disagree with stock generate after the crop. That disagreement is current behavior, not a cache bug.

## Measured results

Environment: sandbox CPU, `torch 2.14.1+cpu`, CUDA not available, batch 1, prompt length 48, 32 new tokens, greedy argmax, one warmup call, dropout 0. Tokens matched between stock and the external cache.

| Run | Parameters | Stock | Cache | Speedup | KV bytes after the run |
|---|---:|---:|---:|---:|---:|
| tiny (dim 64, 4 layers, vocab 128, block 256) | 156,224 | 0.063 s, 507 tok/s | 0.041 s, 787 tok/s | 1.55x | 80,896 |
| FCT 1.4 shape, vocab 4,096 not 16,000 (dim 256, 6 layers, 8/2 heads, hidden 768, block 1024) | 5,573,888 | 0.280 s, 114 tok/s | 0.112 s, 287 tok/s | 2.51x | 242,688 |

Vocab 16,000 (the trainer default) was not timed. It enlarges the tied embedding and the final matmul. Attention cost stays the same, so the speedup ratio should be in the same direction but the absolute tok/s will be lower. These numbers are not a GPU or production-server result. Short prompts understate the stock path's disadvantage, because the quadratic term is still small at length ~80.

## Proposed optimizations

Not implemented in `model.py`. Approval is required before that file changes.

1. **Runtime KV cache inside `generate` only.** Do not write the cache into checkpoints.
2. **RoPE table cached up to `block_size`.** Decode uses the absolute index inside the current window. Document that the window restarts at 0 when stock generate crops, and match that if the cache must stay bit-compatible with today's generate.
3. **Causal mask rule:** `is_causal=True` only when query length equals key length. One-token decode attends to the full cache.
4. **Stop expanding KV heads** when the installed PyTorch supports grouped-query SDPA.
5. **Optional `torch.compile` / bf16** only after the cache matches greedy tokens on CPU float32. Do not combine those experiments in one change.

## Trade-offs

- Cache uses more memory as the sequence grows and makes batching uneven sequences harder.
- A wrong causal mask silently changes tokens. The benchmark exits if greedy tokens diverge; that test has to stay.
- Cropping at `block_size` must clear or shift the cache. Leaving absolute positions in place would change outputs relative to current `generate`.
- The prototype duplicates attention code. The eventual implementation should live next to `GroupedQueryAttention`, not as a second copy, but that is a shared-file edit.

## Benchmark method

`bench_generate.py` builds a random `FCT14`, runs greedy stock decode and the external cache, requires identical token ids, warms up, then times both. It prints tok/s and the final KV byte count. It does not load a trained checkpoint and does not measure quality.

Still needed before any production claim:

- Same test at vocab 16,000 and at prompt lengths 128, 512, and 1024.
- GPU timing, if a GPU is actually available.
- Temperature 0 path through public `generate`, not only argmax.
- A crop test: after `block_size`, cache and stock still match.
- Load `fct-1.4-pretrain.pt` with `weights_only=True` and confirm `model_config` rebuilds the module before timing a real checkpoint.

## Compatibility risks

- Cache tensors must stay out of `state_dict`.
- 1.4 checkpoints remain incompatible with earlier FCT loaders.
- Do not point the Worker at this prototype.
- Enabling `is_causal` on a short query is a known failure on the measured PyTorch build.

## Recommended sequence

1. Keep this benchmark as the regression check (this branch).
2. Human approval to edit `model.py`.
3. Add cache and RoPE table behind `generate`, with greedy parity and the block-size crop test.
4. Only then measure vocab 16,000 and longer prompts.
5. Do not deploy.

## Human decisions required

- Approve or reject a later `model.py` change for a KV cache.
- Decide whether past-`block_size` generation should keep today's crop-and-restart behavior.
- Do not treat the 1.55x / 2.51x CPU figures as a serving capacity number.
