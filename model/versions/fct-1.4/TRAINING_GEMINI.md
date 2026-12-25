# FCT 1.4 — Training and Tokenization Report (Gemini)

- **AI Identity:** Gemini
- **Department:** Training and Tokenization
- **Branch:** `fct/gemini-training`
- **Pull Request:** `[Gemini] FCT 1.4 — Training Improvements`
- **Scope:** Strictly `model/versions/fct-1.4/` training, tokenization, dataset preparation, and corresponding tests. Shared core files, `model.py`, `test_model.py`, and other departments' files were not modified.

## Completed Improvements

### 1. Tokenizer Validation & Provenance (`tokenizer.py`)
- Preserved the exact `SPECIAL_TOKENS` order (`<|pad|>`, `<|unk|>`, `<|bos|>`, `<|eos|>`, `<|user|>`, `<|assistant|>`) and ByteLevel BPE format (`bpe-bytelevel-v1`).
- Added `validate_tokenizer()` and `special_token_ids()` to guarantee minimum byte-level vocabulary size, presence and uniqueness of every required special token, and single-token encoding integrity.
- Added `tokenizer_fingerprint()` (SHA-256) and `verify_tokenizer_matches_checkpoint()` to prevent silent checkpoint/tokenizer mismatch when two different tokenizers share the same vocabulary size. Legacy FCT 1.4.1 checkpoints missing `tokenizer_sha256` remain loadable with an explicit warning.
- Added `inspect_tokenizer_quality()` to measure bytes/token, chars/token, `<|unk|>` rate, and exact UTF-8 round-trip rate.
- Added non-empty UTF-8 validation and configurable `min_frequency` to `train_tokenizer()`.
- **Dependency bug fix (`requirements.txt` & `tokenizer.py`):** Default `tokenizers>=1.0` wheels omit `tokenizers.trainers` (causing `ImportError` on fresh installs against the previous unpinned `tokenizers>=0.15.0`). Pinned `tokenizers>=0.15.0,<1.0` in `model/versions/fct-1.4/requirements.txt` and moved `from tokenizers import trainers` inside `train_tokenizer()` with an explicit version error so loading/validation still works on `tokenizers 1.x`.

### 2. Quality-Controlled Dataset Prep (`data_prep.py`)
- Added UTF-8 line-ending normalization (`normalize_text()`) that preserves code indentation.
- Added document splitting (`split_documents()`), exact-duplicate removal (`deduplicate_documents()`), and cross-split leakage detection (`check_split_overlap()`).
- Added `scan_for_secrets()` to detect common API key / private key / credential assignment patterns and report only line numbers and pattern names (never echoing matched values).
- Added `analyze_corpus()` and `validate_and_deduplicate_jsonl()` with opt-in legacy `{"prompt", "response"}` to `{"messages": [...]}` conversion (`--convert-legacy`).

### 3. Pretraining Pipeline (`pretrain.py`)
- **Optimization correctness:** Decoupled AdamW weight decay (`weight_decay` on 2D+ tensors only; `0.0` on 1D RMSNorm/bias weights, deduplicated across tied embeddings).
- **Checkpoint safety & resume:** Atomic checkpoint and JSON writes (`tempfile` + `os.replace`), full `weights_only=True`-safe `resume-state.pt` (model, optimizer, scaler, torch RNG, train generator) + `resume-rng.json` sidecar, strict resume compatibility checks (`architecture`, `model_config`, `tokenizer_sha256`, `corpus_sha256`), optional `--save-last` and `--no-resume-state`.
- **Reproducibility & evaluation:** Dedicated training batch `torch.Generator`; fixed off-by-one boundary (`len(data) > block_size`); deterministic evenly-spaced evaluation windows (`make_eval_starts()`) with distinct seeds for validation vs test; structured `training-history.jsonl` and expanded `training-summary.json`.
- **Data handling:** Optional `--document-separator` for explicit `<|bos|>/<|eos|>` document boundaries, optional `--split-mode shuffled-docs` (keeping `chronological` default), exact-duplicate cross-split leakage warnings, and credential-pattern warnings.
- **Efficiency & stability:** Optional `--precision auto|fp32|bf16|fp16` with CUDA `GradScaler` for fp16, optional fused AdamW on CUDA, `grad_norm` / perplexity / tokens-per-sec logging, configurable `--weight-decay`, `--max-grad-norm`, `--patience` early stopping, and automatic abort after 3 consecutive non-finite steps.

### 4. Instruction Fine-Tuning Pipeline (`finetune.py`)
- **Critical bug fix — short-conversation truncation:** Previously, `random.randrange(0, len(tokens) - 1)` discarded the user prompt and start of answers even for short conversations fitting inside `block_size`. `slice_window()` now always starts at `0` when a conversation fits inside `block_size + 1`, preserving full prompt context.
- **Follow-up bug fix — long-conversation blind left-truncation (`fit_conversation_to_window()`):** Independently auditing Claude's finding also revealed that `tokens[-(block_size + 1):]` in `load_examples()` still dropped `<|bos|>`, `<|user|>`, and `<|assistant|>` whenever a conversation exceeded `block_size + 1` tokens. Replaced blind tail-slicing with turn-aligned fitting that keeps `<|bos|>`, drops oldest complete turns from the front aligned on `<|user|>` boundaries, right-truncates only overly long assistant replies (without fabricating a synthetic `<|eos|>`), and skips + counts un-trainable rows whose user prompt leaves no room for any assistant token (`data_fitting_stats` in `finetune-summary.json`). `slice_window()` also gained an optional `user_token_id` guard for direct callers passing overlong inputs.
- **Critical bug fix — missing `<|pad|>` check:** Validated `<|pad|>` upfront via `verify_tokenizer_matches_checkpoint()` instead of passing `None` into `torch.full()`.
- **Leakage prevention & held-out test split:** Grouped splitting (`split_grouped_examples()`) by `conversation_id` when present, else by canonical conversation SHA-256 hash, with 90/5/5 train/val/test partitions when >= 3 groups exist (`grouped-train-val-only` for 2 groups). Refuses to split datasets with fewer than 2 independent conversation groups (`ValueError`) rather than leaking a single group across train/validation.
- **Role validation:** Conversations containing an `assistant` message with no preceding `user` turn are safely skipped by default (`skipped_assistant_without_user` in `data_fitting_stats`; opt-in `allow_assistant_without_user=True` in `load_examples()`).
- **Deterministic evaluation:** Replaced unseeded `random.choice` evaluation with deterministic, token-weighted cross-entropy (`evaluate_dataset()`) across validation and held-out test sets.
- **Training stability & provenance:** Decoupled AdamW weight decay, warmup + cosine LR decay, gradient accumulation, optional `--precision`, `--max-grad-norm`, `--patience`, strict `load_state_dict(..., strict=True)`, atomic saves, `tokenizer_sha256` verification, parent checkpoint provenance, `finetune-history.jsonl`, and `finetune-summary.json`.

## Compatibility & Notes for Other Departments

- **Architecture compatibility:** Preserves `FCT14.architecture == "fct-1.4-gqa-rope-swiglu"` and reads/writes `weights_only=True`-safe checkpoints.
- **Cross-department observations (NOT modified here):**
  - **GPT (`model.py`):** `apply_rope()` recomputes frequencies on every forward pass; `generate()` lacks KV caching, `eos_token_id` stopping, repetition penalty, and greedy decoding; `forward()` lacks `attention_mask`/`position_ids` (needed for document packing without cross-document attention leakage); `_init_weights()` does not apply depth scaling to residual projections.
  - **Claude (Evaluation):** Evaluation benchmarks beyond held-out cross-entropy/perplexity (instruction following, reasoning, factual reliability, multi-turn consistency, uncertainty) are outside this department and remain needed.
  - **DeepSeek (Audit):** `.github/workflows/fct-tests.yml` does not install `tokenizers` or execute `model/versions/fct-1.4/` tests; `model/data/conversations.jsonl` contains only 43 legacy `prompt`/`response` rows; production `model/serve.py` does not yet load FCT 1.4 checkpoints.
- **Proposed coordinated changes (require human approval):**
  - Adding a `<|system|>` special token would alter tokenizer vocabulary IDs and break compatibility with existing FCT 1.4.1 tokenizers/checkpoints; not changed here.
  - Adding `model/versions/fct-1.4` tests to `.github/workflows/fct-tests.yml`.
  - Documenting these updates in shared `model/versions/fct-1.4/README.md` once parallel PRs are reviewed.

## Usage Examples

```bash
# Inspect and screen a corpus
python model/versions/fct-1.4/data_prep.py \
  --mode corpus --input path/to/corpus.txt --report corpus-report.json

# Convert and deduplicate legacy prompt/response JSONL into FCT 1.4 messages format
python model/versions/fct-1.4/data_prep.py \
  --mode jsonl --input model/data/conversations.jsonl \
  --convert-legacy --output model/experiments/conversations-v14.jsonl

# Pretrain with document boundaries and resume support
python model/versions/fct-1.4/pretrain.py \
  --data path/to/corpus.txt --out model/experiments/fct-1.4 \
  --document-separator '\n\n' --precision auto \
  --steps 10000 --gradient-accumulation 4 --device auto

# Fine-tune on grouped multi-turn conversations
python model/versions/fct-1.4/finetune.py \
  --data model/experiments/conversations-v14.jsonl \
  --checkpoint model/experiments/fct-1.4/fct-1.4-pretrain.pt \
  --tokenizer model/experiments/fct-1.4/tokenizer.json \
  --out model/experiments/fct-1.4-instruct.pt \
  --warmup-steps 100 --gradient-accumulation 2 --device auto
```

## Important Caveat

No production training run has been executed as part of this PR. All smoke tests run on synthetic toy corpora solely to verify code correctness, tokenizer invariants, leakage checks, checkpointing, resume, and fine-tuning mechanics. These changes do **not** mean FCT 1.4 has learned general language or reasoning capabilities.
