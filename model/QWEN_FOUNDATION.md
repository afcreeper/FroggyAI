# FCT Qwen foundation

FCT's language-model foundation is **Qwen2.5-0.5B-Instruct**. FCT is the
product/model identity and serving adapter; Qwen supplies the pretrained
Transformer weights and tokenizer. The previous scratch-built byte-level
Transformer remains available only as an explicit legacy backend.

## Model files

The inference service expects the official Hugging Face model repository
`Qwen/Qwen2.5-0.5B-Instruct` downloaded into `model/qwen-0.5b/`.
The model files are not committed to Git because they are large. From the
repository root, run the checked-in downloader on a machine with access to
Hugging Face:

```bash
python -m pip install -U huggingface_hub
python scripts/download_qwen.py
```

The script downloads the complete repository snapshot (not only the weight
file), then checks for the model configuration, tokenizer configuration, and
at least one `.safetensors` weight file. By default it saves to
`model/qwen-0.5b/`. You can choose another destination or revision:

```bash
python scripts/download_qwen.py --local-dir /path/to/qwen-model
python scripts/download_qwen.py --revision main
```

The downloader does not run automatically in GitHub Actions and does not
commit model weights to Git. This avoids storing a large model in the source
repository or unexpectedly consuming CI storage/bandwidth.

If network policy blocks Hugging Face, transfer the complete model directory
from an approved machine. Do not create placeholder weights: configuration,
tokenizer, and weight shards must come from the same official model revision.

## Install and run

```bash
python -m pip install -r model/serve-requirements.txt
FCT_BACKEND=qwen \
FCT_QWEN_MODEL_PATH=model/qwen-0.5b \
FCT_API_TOKEN='set-a-private-token' \
uvicorn serve:app --app-dir model --host 127.0.0.1 --port 8000
```

Qwen is the default backend. Startup loads local files only by default, so it
will not silently download model assets. Set
`FCT_QWEN_LOCAL_FILES_ONLY=0` only when online resolution is intentional.
The adapter uses FP16 on CUDA and FP32 on CPU. Benchmark memory and latency
on the actual host before deployment.

The authenticated `POST /generate` API contract is preserved. It uses Qwen's
native chat template and tokenizer. The health endpoint reports the selected
backend and model-load state.

## Legacy compatibility

Set `FCT_BACKEND=legacy` to load an existing scratch-trained FCT checkpoint.
This is a temporary compatibility path, not FCT's default foundation. Keep
old checkpoints until the Qwen-backed service has passed tests.

## Fine-tuning

The existing `train_chat.py` trains the scratch-built byte model; it does not
fine-tune Qwen. Do not use it for Qwen training. Qwen fine-tuning needs a
separate tokenizer-aware supervised fine-tuning pipeline (for example,
Transformers with PEFT/LoRA), reviewed chat data, and held-out evaluation.
That training pipeline is a follow-up step; this change establishes the
Qwen-backed inference path without claiming the old trainer is compatible.
