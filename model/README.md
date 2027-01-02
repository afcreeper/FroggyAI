# FCT — Froggy Conversation Transformer

> **Current foundation:** FCT now defaults to Qwen2.5-0.5B-Instruct for
> inference. This document's FCT 1.2/1.3 scratch-Transformer instructions are
> retained for historical checkpoint compatibility only. See
> [QWEN_FOUNDATION.md](QWEN_FOUNDATION.md) for the current serving setup.
> The old `train_chat.py` does not train or fine-tune Qwen.

**FCT 1.2.0** introduces a decoder-only causal Transformer architecture. It remains an original PyTorch model initialized from random weights; it does not load GPT, LLaMA, BERT, or other pretrained model weights and does not call an external AI model API.

> **Important:** FCT 1.2 is an architecture and training-pipeline upgrade, not a claim that the model is already a capable general-purpose assistant. It needs a much larger, carefully reviewed dataset and substantial training/evaluation before its responses become reliable.

## What changed in 1.2

- Replaced the encoder-decoder stack with a standard decoder-only causal Transformer.
- Increased the default context window from 128 to **512 UTF-8 bytes**.
- Kept the existing 256-ID UTF-8 byte tokenizer so the data pipeline remains usable.
- Retained FCT 1.0 model loading through a legacy compatibility class. Old weights are not silently converted into 1.2 weights.
- Updated scratch and conversational training defaults to FCT 1.2.
- Preserved response-only supervised loss for prompt/response training.

## Architecture

| Setting | FCT 1.2 default |
|---|---:|
| Architecture | Decoder-only causal Transformer |
| Vocabulary | 256 UTF-8 byte IDs |
| Context | 512 bytes |
| Embedding width | 128 |
| Transformer layers | 4 |
| Attention heads | 4 |
| Feed-forward width | 512 |
| Dropout | 0.1 |
| Initialization | Random weights |
| Framework | PyTorch |

The tokenizer is still byte-level: a visible character may use multiple tokens. The next tokenizer milestone should be a versioned subword tokenizer (for example, BPE) with its vocabulary stored alongside each checkpoint. That change is intentionally separate because tokenizer changes make old checkpoints incompatible.

## Install and test

Python 3.10+, PyTorch 2.2+:

```bash
python -m venv .venv
pip install -r model/requirements.txt
PYTHONPATH=model python -m unittest discover -s model/tests -v
```

Passing tests checks software behaviour, not answer quality.

## Run the existing chatbot API

The model already includes a FastAPI chat endpoint in `model/serve.py`.
After training a compatible checkpoint, start it from the repository root:

```bash
FCT_API_TOKEN="set-a-private-token" FCT_CHECKPOINT="model/checkpoints/fct-chat.pt" \
  uvicorn serve:app --app-dir model --host 127.0.0.1 --port 8000
```

Send the conversation history to `POST /generate` with a Bearer token:

```json
{
  "messages": [
    {"role": "user", "content": "Hi!"},
    {"role": "assistant", "content": "Hello!"},
    {"role": "user", "content": "What can you help me with?"}
  ],
  "max_new_tokens": 96,
  "temperature": 0.7,
  "top_k": 40
}
```

The service keeps recent turns within the model's byte context window. FCT 1.2
uses the existing byte tokenizer; FCT 1.4 has a separate tokenizer and is not
yet wired into this service. Keep the API token private and do not expose this
development server directly to the public internet.

## Train from scratch

Prepare reviewed, varied prompt/response examples in `model/data/conversations.jsonl`:

```json
{"prompt":"User: Hi!\\nFCT:","response":"Hello! How can I help?"}
{"prompt":"User: What is a Transformer?\\nFCT:","response":"A Transformer is a neural network architecture that uses attention to process sequences."}
```

Then run:

```bash
python model/train_chat.py --data model/data/conversations.jsonl --steps 2000 --batch-size 8 --device auto
```

The best validation checkpoint is saved to `model/checkpoints/fct-chat.pt`. The raw-text trainer is also available:

```bash
python model/train.py --data model/data/train.txt --steps 3000 --device auto
```

Use original or appropriately licensed data. Do not include private conversations, credentials, personal records, or sensitive information. A few dozen examples only test the pipeline; they do not teach general conversation. Begin with at least 1,000 varied, reviewed examples, then expand based on held-out evaluation.


## FCT 1.3 experimental sparse-MoE mode

FCT 1.3 is an optional experiment built on the existing FCT 1.2 decoder-only
Transformer. It adds top-k sparse Mixture-of-Experts routing, SwiGLU expert
feed-forward networks, RMSNorm on the final hidden state, and a routing
load-balancing auxiliary loss. This is an independent adaptation of the MoE
idea, not a reproduction of DeepSeekMoE and not a use of DeepSeek weights.

Source-code reference: [DeepSeek-V3](https://github.com/deepseek-ai/DeepSeek-V3).
Its code is MIT-licensed, while model assets have separate terms. FCT uses
independently written, small-scale adaptations of selected ideas (sparse MoE
and multi-token prediction); it does not include DeepSeek source files or weights.
If source code is copied in a future change, retain its MIT copyright and licence notice.

### Train an FCT 1.3 candidate

Save the experiment separately so the current checkpoint remains untouched:

```bash
python model/train_chat.py \
  --architecture fct-1.3-moe \
  --num-experts 4 \
  --data model/data/conversations.jsonl \
  --out model/experiments/fct-1.3 \
  --steps 2000 \
  --batch-size 8 \
  --device auto
```

The default trainer remains FCT 1.2 when no architecture is specified. The old
CLI spelling `fct-2.0` is accepted as a compatibility alias for FCT 1.2; it does
not identify a separate model release.
Fine-tuning preserves the checkpoint's saved architecture; FCT 1.2 and legacy
weights are not silently converted into FCT 1.3. The candidate checkpoint records model version `1.3.1` and its top-k/SwiGLU
architecture identifier. The default top-k value is 2.

Training also supports gradient accumulation, linear warmup, cosine learning-rate decay, and AdamW weight decay. These improve training control, not guaranteed answer quality. This is experimental, not a demonstrated quality improvement. Compare it with
FCT 1.2 using the same reviewed data, held-out test set, training budget, and
generation settings. Inspect generated answers before considering deployment.


## DeepSeek-inspired interactive chat

FroggyAI includes an optional terminal chat runner adapted from the interactive
conversation-loop pattern in DeepSeek-V3's
[`inference/generate.py`](https://github.com/deepseek-ai/DeepSeek-V3/blob/main/inference/generate.py).
It uses the existing FCT checkpoint, FCT byte tokenizer, and FCT prompt format;
it does **not** load DeepSeek weights or replace FCT.

Run it from the repository root after training an FCT checkpoint:

```bash
python model/deepseek_chat.py --checkpoint model/checkpoints/fct-chat.pt
```

Optional settings:

```bash
python model/deepseek_chat.py \\
  --checkpoint model/checkpoints/fct-chat.pt \\
  --device auto \\
  --max-new-tokens 48 \\
  --temperature 0.8 \\
  --top-k 40
```

Inside the chat, use `/clear` to reset the conversation, `/help` for commands,
and `/exit` to quit. The conversation is held in memory by the local process.
The adapted chat-loop portions retain the DeepSeek MIT license notice in
`model/deepseek_chat.py`; DeepSeek model weights are not included.

## FCT 1.0 checkpoint compatibility

The inference service and local generator automatically detect FCT 1.0 encoder-decoder checkpoints and load them with the legacy model class. They also load FCT 1.2 decoder-only checkpoints. FCT 1.0 weights cannot be directly fine-tuned into the different 1.2 architecture; use a fresh 1.2 training run for the new model. To continue training an old checkpoint, the trainer preserves its legacy architecture.

## Training and deployment

See [TRAINING_PLAN.md](TRAINING_PLAN.md) for dataset preparation, hardware guidance, and evaluation. See [LLAMA_TEACHER_AND_SPEED.md](LLAMA_TEACHER_AND_SPEED.md) for the optional Meta Llama teacher workflow and inference speed controls. Train locally or in a GPU notebook; do not train on the Render free inference service. Keep the current production checkpoint as a rollback copy. Only replace it after the candidate has passed tests and fixed held-out quality checks.

## Limitations

- The model is still small and has no pretrained language knowledge. The optional Meta Llama teacher creates reviewable training drafts; it does not transfer Llama weights or run in production chat.
- The tokenizer remains byte-level and the 512-byte context is still short compared with modern language models.
- It may produce repetitive, nonsensical, or incorrect text.
- It has no built-in factual database, web access, or automatic learning from live chats.
- A larger architecture alone does not create intelligence; data quality, training compute, evaluation, and iteration are essential.
