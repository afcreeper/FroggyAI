# FCT 1.4-V3Exp — DeepSeek-V3 Reference Feature Suite (Pure PyTorch)

This standalone module implements the trainable, single-device features from
`DeepSeek-V3-main` (MIT `LICENSE-CODE`) in pure PyTorch, keeping
`model/versions/fct-1.4/` and all existing checkpoints intact.

## Feature Matrix

| DeepSeek-V3 Reference Feature | Status in `fct-1.4-v3exp/` | Notes |
| --- | --- | --- |
| **Multi-Head Latent Attention (MLA)** | Implemented ([`model.py`](model.py)) | Low-rank Q/KV compression, decoupled NoPE + RoPE head dims, full-sequence training path, and matrix-absorbed latent KV cache |
| **YaRN RoPE scaling + `mscale`** | Implemented ([`model.py`](model.py)) | Precomputed complex buffer; scales low-frequency bands when `max_seq_len > original_seq_len` |
| **DeepSeekMoE (shared + routed experts)** | Implemented ([`model.py`](model.py)) | `sigmoid` / `softmax` gate, grouped top-k routing, `route_scale`, dense prefix layers |
| **Auxiliary-loss-free load balancing** | Implemented ([`model.py`](model.py)) | Sign-update bias balancing (`update_moe_biases()`) + `moe_stats()` diagnostics |
| **Sequential Multi-Token Prediction (MTP)** | Implemented ([`model.py`](model.py)) | Configurable `mtp_depth` modules sharing tied `lm_head`, respecting `ignore_index=-100`, plus `mtp_draft()` |
| **Batched prompt-masked generation** | Implemented ([`model.py`](model.py), [`generate.py`](generate.py)) | Variable-length `generate_batch()`, EOS stopping, `top_k`, `top_p`, exponential-race sampling |
| **Block-wise FP8 + `ue8m0` scales** | Implemented ([`quant.py`](quant.py)) | Pure-PyTorch `float8_e4m3fn` activation/weight quantization reference (no Triton required) |
| **JSON config presets** | Implemented ([`configs/`](configs/)) | `fct_v3exp_tiny.json`, `fct_v3exp_base.json`, `fct_v3exp_longctx.json` |
| **Pretrain / Finetune / Generate CLIs** | Implemented | Reuses `fct-1.4` tokenizer, data prep, turn-aligned fitting, strict grouped splitting, SHA-256 verification |
| Multi-node `torch.distributed` EP/TP & Triton FP8 GEMMs | Not included (by design) | Requires H800/multi-GPU CUDA cluster; unsuitable for single-device / CPU FroggyAI setup |
| Pretrained DeepSeek-V3 weights | Not included | FCT is trained from random initialization on rights-cleared data |

## License & Provenance

- Adapted strictly from MIT-licensed **code** (`LICENSE-CODE`) in `DeepSeek-V3-main.zip` (preserved verbatim in [THIRD_PARTY_LICENSE_DEEPSEEK.txt](THIRD_PARTY_LICENSE_DEEPSEEK.txt), Copyright (c) 2023 DeepSeek).
- No DeepSeek weights or `LICENSE-MODEL` artifacts are included.

## Usage

```bash
# Run tests
PYTHONPATH=model/versions/fct-1.4-v3exp python -m unittest discover -s model/versions/fct-1.4-v3exp -p "test_*.py" -v

# Pretrain from a rights-cleared UTF-8 corpus
python model/versions/fct-1.4-v3exp/pretrain.py \
  --data path/to/corpus.txt \
  --config model/versions/fct-1.4-v3exp/configs/fct_v3exp_base.json \
  --out model/experiments/fct-1.4-v3exp \
  --steps 10000 --gradient-accumulation 4 --device auto

# Fine-tune on grouped multi-turn conversations
python model/versions/fct-1.4-v3exp/finetune.py \
  --data path/to/conversations.jsonl \
  --checkpoint model/experiments/fct-1.4-v3exp/fct-1.4-v3exp-pretrain.pt \
  --tokenizer model/experiments/fct-1.4-v3exp/tokenizer.json \
  --out model/experiments/fct-1.4-v3exp-instruct.pt \
  --steps 3000 --device auto

# Generate (single prompt, batched file, or interactive chat)
python model/versions/fct-1.4-v3exp/generate.py \
  --checkpoint model/experiments/fct-1.4-v3exp-instruct.pt \
  --tokenizer model/experiments/fct-1.4-v3exp/tokenizer.json \
  --interactive
```

## Status & Limitations

- Passing tests verifies architectural math, gradient flow, cache parity, quantization round-trip bounds, and CLI wiring — **not** learned language quality or superiority over FCT 1.4 GQA.
- Checkpoints use architecture ID `"fct-1.4-v3exp-mla-yarn-moe"` and are not compatible with FCT 1.4 (`fct-1.4-gqa-rope-swiglu`).
- Pure-PyTorch MoE routing and FP8 quantization are reference implementations, not fused CUDA/Triton kernels.
