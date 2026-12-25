# FCT 1.4-V3Exp — Experimental DeepSeek-V3-Adapted Module

This isolated experimental module adapts three MIT-licensed architectural ideas
from `DeepSeek-V3-main/inference/model.py` into a compact, single-device,
fully trainable pure-PyTorch model — while keeping `model/versions/fct-1.4/`
and existing FCT 1.4 checkpoints completely untouched.

> **Branch & Coordination Note:** Submitted on branch `fct/gemini-deepseek-v3-exp`
> for human owner and GPT Architecture department review before merging into `main`.

## Adapted Components

| Component | FCT 1.4 (`model/versions/fct-1.4/`) | FCT 1.4-V3Exp (`model/versions/fct-1.4-v3exp/`) |
| --- | --- | --- |
| Attention | Grouped-Query Attention (GQA) | **Multi-Head Latent Attention (MLA)** with low-rank Q/KV compression & matrix-absorbed latent KV cache |
| Positional encoding | Standard RoPE (recomputed per step) | **YaRN-scaled RoPE** (precomputed complex buffer + `mscale` softmax scaling when extending context) |
| Feed-forward | Dense SwiGLU | Dense first `n_dense_layers` + **DeepSeekMoE** (shared + routed SwiGLU experts) |
| Load balancing | N/A | **Auxiliary-loss-free bias balancing** (`DeepSeekMoEGate.update_load_balance_bias()`) |
| Dependencies | `torch>=2.2.0` | `torch>=2.2.0` only (no `triton`, no `torch.distributed`, no `transformers`/`safetensors`) |

## License & Provenance

- Adapted strictly from MIT-licensed **code** (`LICENSE-CODE`) in `DeepSeek-V3-main.zip` (preserved verbatim in [THIRD_PARTY_LICENSE_DEEPSEEK.txt](THIRD_PARTY_LICENSE_DEEPSEEK.txt), Copyright (c) 2023 DeepSeek).
- Contains **no** DeepSeek pretrained weights, no `LICENSE-MODEL` artifacts, and no FP8 Triton kernels.
- FroggyAI / FCT remains initialized from random weights and trained on your own rights-cleared data.

## Run Tests

```bash
PYTHONPATH=model/versions/fct-1.4-v3exp python -m unittest discover -s model/versions/fct-1.4-v3exp -p "test_*.py" -v
```

## Limitations & Status

- Experimental prototype only — **not** wired into `pretrain.py`, `finetune.py`, `evaluation/`, or production `serve.py`.
- Starts from random weights; passing unit tests does **not** prove superior language quality or training throughput over FCT 1.4 GQA. Benchmark on identical token budgets, datasets, and held-out evaluations before adopting.
- Not checkpoint-compatible with FCT 1.4 (`fct-1.4-gqa-rope-swiglu`).
