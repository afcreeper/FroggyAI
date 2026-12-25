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

The tables are registered as non-persistent buffers. They move with the module across devices, are not trainable parameters, are omitted from state_dict, and have a maximum length tied to the configured model block size. This reduces repeated RoPE setup work without changing the position-embedding scheme or increasing supported context length.

### 2. Generation termination and mode safety

The generation method now accepts an optional eos_token_id. When supplied, generation stops once every sequence in the batch has emitted EOS.

The method restores the model's original train/eval mode in a finally block, including when generation raises an exception. Additional validation checks token ID dtype, vocabulary bounds, and EOS-token bounds.

## Compatibility

- The model architecture identifier remains fct-1.4-gqa-rope-swiglu.
- Learned parameter names and tensor shapes are unchanged.
- RoPE cache buffers are non-persistent and do not appear in checkpoints.
- Existing callers can continue calling generate(input_ids, max_new_tokens, temperature, top_k); EOS stopping is opt-in.
- This does not make FCT 1.4 checkpoints compatible with the older production inference service. That service uses a different model and byte-oriented prompt path.

## Tests added

The architecture test suite now includes checks for forward/backward passes, GQA output shape, non-persistent RoPE cache buffers, rejection of sequences longer than the RoPE cache, EOS termination and restoration of training mode, invalid EOS token rejection, and invalid GQA dimensions.

**Execution status:** These tests were added but were not executed in this environment. They must pass in CI or a local environment with the project's declared dependencies before merging.

## Known limitations and next investigations

- GQA currently expands key/value heads with repeat_interleave; a memory-saving native GQA SDPA path could be evaluated when the minimum supported PyTorch version and target devices are confirmed.
- Generation still recomputes the full context on every token; a KV cache is a separate, larger optimization and requires dedicated correctness and memory tests.
- The model has no evidence of useful learned capabilities until trained on suitable data and evaluated on held-out tasks.
- Production serving needs a dedicated FCT 1.4 tokenizer-aware loader and prompt path before any candidate checkpoint can be deployed.
