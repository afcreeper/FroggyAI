# FCT 1.4.1 — experimental generation

FCT 1.4.1 is an experimental, independently initialized model generation. It
lives beside earlier FCT versions; it does not replace or convert their code
or checkpoints.

## Architecture

- Decoder-only causal Transformer.
- ByteLevel BPE tokenizer, saved as `tokenizer.json` beside the experiment.
- Grouped-query attention (GQA), rotary position embeddings (RoPE).
- RMSNorm before attention and feed-forward blocks.
- SwiGLU feed-forward networks.
- Tied token embedding and language-model output weights.
- PyTorch scaled-dot-product attention.

Initial defaults are intentionally modest and configurable: 256 hidden width,
6 layers, 8 query heads, 2 KV heads, 768 SwiGLU width, and 1,024-token context.
These are starting settings, not claims of superior quality.

## Install

From the repository root:

```bash
pip install -r model/versions/fct-1.4/requirements.txt
```

## Prepare data and pretrain

Use a UTF-8 text corpus that you own or are licensed to use. The training
script creates chronological 90/5/5 train/validation/test splits. When it
trains a tokenizer, BPE merges are fitted on the training split only; held-out
validation and test text are not used to build the tokenizer.

The trainer supports gradient accumulation, linear warmup, cosine learning
rate decay, gradient clipping, repeated validation batches, and selection of
the best validation checkpoint. The final test loss is measured after
restoring that best checkpoint.

```bash
python model/versions/fct-1.4/pretrain.py \
  --data path/to/your/licensed-corpus.txt \
  --out model/experiments/fct-1.4 \
  --steps 10000 --gradient-accumulation 4 --device auto
```

For subsequent runs with the same tokenizer, pass
`--tokenizer model/experiments/fct-1.4/tokenizer.json`. The tokenizer must
remain fixed for a checkpoint's lifetime.

## Instruction fine-tuning

After pretraining, use supervised conversations to teach FCT to respond to
instructions and maintain a useful user/assistant exchange format. The
fine-tuner masks user-message tokens from the loss and learns from assistant
response tokens (including the end-of-turn token).

Each JSONL line must contain a `messages` array, for example:

```json
{"messages":[{"role":"user","content":"Explain why the sky looks blue."},{"role":"assistant","content":"Sunlight contains many colours. Air molecules scatter shorter blue wavelengths more strongly, so blue light reaches our eyes from across the sky."}]}
```

Run it with the matching pretrained checkpoint and tokenizer:

```bash
python model/versions/fct-1.4/finetune.py \
  --data path/to/your/licensed-conversations.jsonl \
  --checkpoint model/experiments/fct-1.4/fct-1.4-pretrain.pt \
  --tokenizer model/experiments/fct-1.4/tokenizer.json \
  --out model/experiments/fct-1.4-instruct.pt
```

Use diverse, accurate, rights-cleared examples: explanations, multi-turn
context, reasoning, uncertainty, corrections, summarization, and safe refusal
behavior. Keep a separate held-out evaluation set; low training loss alone
does not prove understanding or reliable answers.

## Compatibility and status

FCT 1.4 uses a different tokenizer and parameter layout. Its checkpoints are
not compatible with earlier FCT model versions. Do not point the production
inference service at these candidate checkpoints until a separate loader,
quality evaluation, and explicit deployment decision exist.

No training is performed by adding this code. The model starts with random
weights. A small corpus will overfit and will not produce a capable assistant.
Build a large, diverse, rights-cleared corpus and evaluate on held-out tasks,
including code and Minecraft modding, before considering fine-tuning or release.

DeepSeek publications can inform design choices, but this implementation is
written independently; it does not copy DeepSeek source code or use its weights.
Review upstream licences before reusing any external implementation.


## Serve a trained FCT 1.4 checkpoint

The dedicated inference API is separate from the legacy FCT service. Install the
versioned requirements, then start it from the repository root:

```bash
pip install -r model/versions/fct-1.4/requirements.txt
FCT14_CHECKPOINT=model/experiments/fct-1.4-instruct.pt \\
FCT14_TOKENIZER=model/experiments/fct-1.4/tokenizer.json \\
FCT14_API_TOKEN='replace-with-a-long-random-secret' \\
PYTHONPATH=model/versions/fct-1.4 \\
uvicorn serve:app --host 0.0.0.0 --port 8001
```

The service exposes `/health` and an authenticated `/generate` endpoint. The
checkpoint and tokenizer must come from the same FCT 1.4 training run. Do not
start the service with a randomly initialized or untrained checkpoint and
expect useful conversation quality.

To connect it to FroggyAI, configure these Cloudflare Worker variables:

- `FCT14_API_URL`: the base URL of this service (without `/generate`).
- `FCT14_API_TOKEN`: the same bearer token configured on the inference service; store it as a Worker secret.

Then choose **FCT 1.4 Experimental** from the model picker in FroggyAI. The
option remains disabled until `FCT14_API_URL` is configured. The browser sends
the selected model with each chat request; the Worker validates the choice and
routes model calls, web-fetch continuations, and MCP follow-up turns through
the selected backend. This integration does not train the model or make its
current experimental weights GPT-3-level.
