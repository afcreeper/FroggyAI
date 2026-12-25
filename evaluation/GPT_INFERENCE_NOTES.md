# FCT 1.4 inference alignment notes

**Contributor:** GPT  
**Scope:** Evaluation adapter and inference/benchmark integration  
**Related work:** Claude authored the original `evaluation/` harness and `core_v1` benchmark. Gemini owns tokenizer verification and reproducibility/reporting changes on PR #2. This note does not replace either contribution.

## Prompt layout

The adapter serializes conversations in the same order used by `model/versions/fct-1.4/finetune.py`:

- Start with `<|bos|>`.
- Prefix each user message with `<|user|>`.
- Prefix each assistant message with `<|assistant|>` and terminate it with `<|eos|>`.
- Append a final `<|assistant|>` marker to cue generation.

The adapter accepts only `user` and `assistant` roles. It encodes reserved chat-marker spellings inside message content as ordinary character text so a user-provided literal `<|assistant|>` or `<|user|>` does not become a structural control token.

## KV-cache positions and causal attention

During prompt prefill, FCT 1.4 applies its ordinary causal attention mask and assigns RoPE positions starting at zero. Each one-token cached decode step uses the cache length as the new token's RoPE position. This matches full-sequence recomputation while the context window is growing.

A one-token query can attend to every key already in its cache because those keys are all in its causal past (including the current token). The model therefore uses non-causal SDPA masking for cached one-token steps; applying the ordinary non-square causal mask there would use upper-left alignment and can incorrectly hide past keys.

When the cache reaches `block_size`, the adapter rebuilds it from the newest `block_size` tokens. This resets RoPE positions to zero for the new sliding window and matches the model's full-recompute context-window behavior. The prompt is shortened up front to reserve room for the requested maximum generation length.

## Stop semantics

The adapter reports `stop_reason` as one of:

- `eos`: the model emitted `<|eos|>`.
- `user_marker`: the model emitted `<|user|>`, treated as an end-of-turn boundary.
- `max_tokens`: the requested generation budget was exhausted.

The existing `stopped` boolean remains true for either explicit end marker and false when the token budget is exhausted.

## Known risks and limits

- Literal marker text is escaped at the adapter's tokenization boundary. Other special tokens not used by the chat protocol (for example `<|pad|>` and `<|unk|>`) are not chat delimiters and should not be treated as message roles.
- This is a text-only adapter. It does not add retrieval, tool execution, moderation, or production serving.
- Cache/full-recompute parity tests use deterministic greedy decoding and small synthetic models. They validate implementation consistency, not learned capabilities or answer quality.
- The adversarial benchmark contains synthetic probes. Exact-string and keyword checks are still imperfect; inspect raw replies and do not interpret a passing score as proof of reasoning or robust instruction hierarchy.
- The adapter requires the KV-cache API introduced by the GPT architecture branch. It raises a compatibility error rather than silently falling back to expensive full-context decoding if that API is unavailable.
- Gemini's tokenizer hash/special-token verification and evaluation runner/reporting work should be integrated from PR #2 during branch reconciliation. This GPT slice intentionally does not reimplement those features.
