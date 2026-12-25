# FCT 1.4 Architecture Notes

**Contributor:** GPT  
**Workstream:** Architecture and model design  
**Development branch:** fct/gpt-architecture

## Current architecture

FCT 1.4 is an independently initialized decoder-only causal Transformer. Its current design uses token embeddings tied to the language-model output projection, pre-normalization with RMSNorm, grouped-query attention (GQA), rotary position embeddings (RoPE), SwiGLU feed-forward blocks, and PyTorch scaled-dot-product attention with a causal mask.

The default configuration is intentionally small: 256 hidden dimensions, six layers, eight query heads, two key/value heads, and a 1,024-token context. These defaults are engineering starting points, not evidence of model quality.

## Changes in this GPT workstream

### 1. Precomputed rotary embeddings

Previously, every attention forward pass rebuilt the RoPE frequency tensor and recalculated sine and cosine values for the current sequence length.

The updated attention module precomputes the cosine and sine tables once when the module is initialized. Each forward pass slices the tables to the active sequence length.

The tables are registered as non-persistent buffers. They move with the module across devices, are not trainable parameters, are omitted from `state_dict`, and have a maximum length tied to the configured model block size. This reduces repeated RoPE setup work without changing the position-embedding scheme or increasing supported context length.

### 2. Incremental key/value cache

Generation previously ran a full forward pass over the current context for every new token. The updated model supports an optional per-layer KV cache:

- The initial prompt is processed once to produce logits and compact key/value tensors.
- Each subsequent decoding step processes only the newly generated token and appends its rotated keys and values to the cache.
- The cache stores the smaller GQA key/value head count; KV heads are expanded only for the attention operation.
- Cached decoding accepts one new token at a time. The first prompt prefill still uses the normal causal mask; a one-token cached query can attend to all keys already in its causal past.
- When the cache reaches `block_size`, generation rebuilds it from the newest sliding context window. This preserves the previous context-window behavior instead of growing beyond the configured limit.

Call `model(input_ids, use_cache=True)` to receive `(logits, loss, past_key_values)`. Pass the returned cache as `past_key_values=...` with `use_cache=True` on the next one-token call. The default forward call continues returning the original two values, `(logits, loss)`.

KV tensors are runtime state only; they are not model parameters and are not written into checkpoints.

### 3. Generation termination and mode safety

The generation method accepts an optional `eos_token_id`. When supplied, generation stops once every sequence in the batch has emitted EOS.

Generation now uses the KV cache, restores the model's original train/eval mode in a `finally` block (including when generation raises), and validates token ID dtype, vocabulary bounds, and EOS-token bounds.

## Compatibility

- The model architecture identifier remains `fct-1.4-gqa-rope-swiglu`.
- Learned parameter names and tensor shapes are unchanged.
- RoPE tables are non-persistent buffers and do not appear in checkpoints.
- KV caches are ephemeral runtime values and do not alter checkpoint formats.
- Existing callers can continue calling `generate(input_ids, max_new_tokens, temperature, top_k)`; EOS stopping remains opt-in.
- Existing forward callers still receive `(logits, loss)` unless they explicitly set `use_cache=True`.
- This does not make FCT 1.4 checkpoints compatible with the older production inference service. That service uses a different model and byte-oriented prompt path.

## Tests added

The architecture test suite covers forward/backward passes, GQA output shape, non-persistent RoPE buffers, full-forward versus cached-forward logit parity, cache length growth, rejection of invalid multi-token cached steps, sliding-window cache rebuild, EOS termination, generation mode restoration (including exceptions), and invalid GQA dimensions.

The GitHub Actions workflow now runs the isolated FCT 1.4 architecture tests in addition to the existing model regression suite.

**Execution status:** The new tests have been added. Their actual CI result must be checked on this branch before merging; no training-quality claim is made by these architecture tests.

## Known limitations and next investigations

- GQA currently expands key/value heads with `repeat_interleave`; a memory-saving native GQA SDPA path could be evaluated when the minimum supported PyTorch version and target devices are confirmed.
- KV caching reduces repeated attention and projection work during autoregressive generation, but has not yet been benchmarked across target hardware. Cache memory grows with sequence length and layer count.
- The model has no evidence of useful learned capabilities until trained on suitable data and evaluated on held-out tasks.
- Production serving still needs a dedicated FCT 1.4 tokenizer-aware loader and prompt path before any candidate checkpoint can be deployed.
